require("dotenv").config({ quiet: true });

const { ClobClient, SignatureTypeV2: SignatureType, Side, OrderType } = require("@polymarket/clob-client-v2");
const { Wallet } = require("ethers");
const axios = require("axios");
axios.defaults.proxy = false;

const wallet = new Wallet(
  process.env.PRIVATE_KEY?.startsWith("0x") ? process.env.PRIVATE_KEY : "0x" + (process.env.PRIVATE_KEY || "")
);
const signer = {
  address:        wallet.address,
  getAddress:     () => Promise.resolve(wallet.address),
  _signTypedData: (d, t, v) => wallet.signTypedData(d, t, v),
  signMessage:    (m) => wallet.signMessage(m),
};
const PROXY_WALLET = "0xe7a22EaCFBf4B23EA8dAE9A9c94F744c1FD82D6A";
const clob = new ClobClient({
  host: "https://clob.polymarket.com",
  chain: 137,
  signer,
  creds: { key: process.env.CLOB_API_KEY, secret: process.env.CLOB_SECRET, passphrase: process.env.CLOB_PASSPHRASE },
  signatureType: SignatureType.POLY_GNOSIS_SAFE,
  funderAddress: PROXY_WALLET,
});

const TOKEN_ID = "20257190540739490630509657713144742134547949967093643458458133445357169845406";
const SIZE      = 2.8;
const ENTRY     = 0.358;

async function main() {
  console.log("Selling NY Knicks YES position...");

  // Получаем текущую цену
  const [bidR, askR] = await Promise.all([
    axios.get("https://clob.polymarket.com/price", { params: { token_id: TOKEN_ID, side: "sell" }, timeout: 6000 }),
    axios.get("https://clob.polymarket.com/price", { params: { token_id: TOKEN_ID, side: "buy"  }, timeout: 6000 }),
  ]);
  const bestBid = parseFloat(bidR.data?.price ?? 0);
  const bestAsk = parseFloat(askR.data?.price ?? 1);
  console.log(`Orderbook: bid=${bestBid} ask=${bestAsk} spread=${(bestAsk - bestBid).toFixed(3)}`);

  // Цена продажи — чуть ниже bid для гарантированного исполнения
  const sellPrice = parseFloat((bestBid * 0.995).toFixed(4));
  const pnlPct    = ((sellPrice - ENTRY) / ENTRY * 100).toFixed(1);
  const pnlUsd    = ((sellPrice - ENTRY) * SIZE).toFixed(3);
  console.log(`Sell price: ${sellPrice} | PnL: +${pnlPct}% (+$${pnlUsd})`);

  const tickSize = await clob.getTickSize(TOKEN_ID).catch(() => "0.01");
  const resp = await clob.createAndPostOrder(
    { tokenID: TOKEN_ID, price: sellPrice, size: SIZE, side: Side.SELL },
    { tickSize, negRisk: false },
    OrderType.GTC
  );

  if (resp.success === false || resp.error || resp.errorMsg) {
    console.error("Order rejected:", resp.errorMsg || JSON.stringify(resp));
    process.exit(1);
  }

  console.log("✅ Order placed!");
  console.log("Order ID:", resp.orderID || resp.id || JSON.stringify(resp).slice(0, 120));

  // Обновляем positions.json — убираем Knicks
  const fs = require("fs");
  const pos = JSON.parse(fs.readFileSync("/root/polymarket-bot/positions.json", "utf8"));
  delete pos["553858"];
  fs.writeFileSync("/root/polymarket-bot/positions.json", JSON.stringify(pos, null, 2));
  console.log("Removed from positions.json");
}

main().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
