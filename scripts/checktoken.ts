import { env } from "../src/config/env.js";
async function main() {
  const r = await fetch("https://api.kite.trade/user/profile", { headers: { "X-Kite-Version": "3", Authorization: `token ${env.KITE_API_KEY}:${env.KITE_ACCESS_TOKEN}` } });
  const j: any = await r.json();
  console.log(r.status, j.status === "success" ? `TOKEN OK — ${j.data.user_name}` : JSON.stringify(j).slice(0, 200));
}
main();
