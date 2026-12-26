import { env } from "../src/config/env.js";
import { fetchQuotes, placeOrder, getOrderStatus, cancelOrder, type KiteCredentials } from "../src/broker/kiteClient.js";

/**
 * Live order-pipeline smoke test: place a minimal LIMIT BUY on a cheap far-OTM
 * option at the bid (very unlikely to fill), verify order status, then cancel.
 * Run ONLY during market hours with a valid access token.
 */
const SYMBOL = "NFO:NIFTY26DEC24650PE";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };

const quotes = await fetchQuotes(creds, [SYMBOL]);
const q = quotes[SYMBOL];
if (!q) throw new Error(`No quote for ${SYMBOL}`);
const bid = q.depth?.buy?.[0]?.price ?? Math.max(0.05, q.last_price - 0.5);
const qty = 65; // 1 NIFTY lot
console.log(`Quote: LTP=${q.last_price} bid=${bid} ask=${q.depth?.sell?.[0]?.price ?? "?"}`);

const { orderId } = await placeOrder(creds, {
  exchange: "NFO",
  tradingsymbol: "NIFTY26DEC24650PE",
  transactionType: "BUY",
  orderType: "LIMIT",
  quantity: qty,
  product: "MIS",
  price: Math.max(0.05, Number((bid - 0.05).toFixed(2))),
  tag: "ordertest",
});
console.log(`PLACED order_id=${orderId} @ ₹${Math.max(0.05, Number((bid - 0.05).toFixed(2)))}`);

await new Promise((r) => setTimeout(r, 2500));
const st = await getOrderStatus(creds, orderId);
console.log(`STATUS: ${JSON.stringify(st)}`);

try {
  await cancelOrder(creds, orderId);
  console.log("CANCEL: accepted");
} catch (e) {
  console.log(`CANCEL failed (may have already filled/completed): ${e instanceof Error ? e.message : e}`);
}
const st2 = await getOrderStatus(creds, orderId);
console.log(`FINAL STATUS: ${st2?.status} filledQty=${st2?.filledQuantity}`);
