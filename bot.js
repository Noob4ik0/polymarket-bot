require("dotenv").config({ quiet: true });
const { ClobClient, SignatureType, Side, OrderType, AssetType } = require("@polymarket/clob-client");
const { Wallet } = require("ethers");
const axios = require("axios");

// ── Config ─────────────────────────────────────────────────────────────────
const CONFIG = {
  CLOB_HOST:           "https://clob.polymarket.com",
  GAMMA_API:           "https://gamma-api.polymarket.com",
  CHAIN_ID:            137,

  // Strategy
  EXIT_PROFIT_PCT:     3,      // Take-profit %
  STOP_LOSS_PCT:       2,      // Stop-loss %
  ORDER_SIZE_USD:      3,      // USDC per trade
  MIN_SPREAD:          0.01,
  MAX_SPREAD:          0.15,
  MIN_LIQUIDITY:       500,    // USDC total depth
  ENTRY_WINDOW_MIN:    1.5,    // skip if < 1.5 min left
  POLL_INTERVAL_MS:    8_000,
};

// ── Signer (ethers v6 → SDK compat wrapper) ────────────────────────────────
const wallet = new Wallet(
  process.env.PRIVATE_KEY.startsWith("0x")
    ? process.env.PRIVATE_KEY
    : "0x" + process.env.PRIVATE_KEY
);

const signer = {
  address:       wallet.address,
  getAddress:    () => Promise.resolve(wallet.address),
  _signTypedData: (domain, types, value) => wallet.signTypedData(domain, types, value),
  signMessage:   (msg) => wallet.signMessage(msg),
};

const creds = {
  key:        process.env.CLOB_API_KEY,
  secret:     process.env.CLOB_SECRET,
  passphrase: process.env.CLOB_PASSPHRASE,
};

const client = new ClobClient(
  CONFIG.CLOB_HOST,
  CONFIG.CHAIN_ID,
  signer,
  creds,
  SignatureType.EOA
);

// ── State ──────────────────────────────────────────────────────────────────
const positions    = {};   // tokenId → { entryPrice, side, orderId }
const priceHistory = {};   // tokenId → [midPrice,...]

// ── Logging ────────────────────────────────────────────────────────────────
function log(msg, level = "INFO") {
  const ts   = new Date().toLocaleTimeString("ru-RU");
  const icon = { INFO: "[INFO]", WARN: "[WARN]", ERROR: "[ERR ]", TRADE: "[TRADE]", SIGNAL: "[>>>] " }[level] || "";
  console.log(`[${ts}] ${icon} ${msg}`);
}

// ── Market finding ─────────────────────────────────────────────────────────
async function findBtcMarkets() {
  const now = Math.floor(Date.now() / 1000);
  const w   = 300; // 5-min window
  const slugs = [-1, 0, 1, 2].map(i => "btc-updown-5m-" + (Math.round(now / w) * w + i * w));
  const markets = [];

  for (const slug of slugs) {
    try {
      const r   = await axios.get(`${CONFIG.GAMMA_API}/markets`, { params: { slug }, timeout: 8000 });
      const arr = Array.isArray(r.data) ? r.data : [r.data];
      for (const m of arr) {
        if (!m?.question) continue;
        const end     = m.endDate || m.events?.[0]?.endDate;
        if (!end) continue;
        const minLeft = (new Date(end) - Date.now()) / 60000;
        if (minLeft < 0 || minLeft > 8) continue;
        const raw    = m.clobTokenIds || m.tokens || "[]";
        const tokens = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!tokens[0]) continue;
        markets.push({ market: m, yesId: tokens[0], noId: tokens[1], minLeft, title: m.question });
      }
    } catch { continue; }
  }
  return markets;
}

// ── Order book ─────────────────────────────────────────────────────────────
function analyzeBook(book) {
  if (!book?.bids?.length || !book?.asks?.length) return null;
  const bestBid = parseFloat(book.bids[0].price);
  const bestAsk = parseFloat(book.asks[0].price);
  const bidLiq  = book.bids.slice(0, 5).reduce((s, l) => s + parseFloat(l.size) * parseFloat(l.price), 0);
  const askLiq  = book.asks.slice(0, 5).reduce((s, l) => s + parseFloat(l.size) * parseFloat(l.price), 0);
  return {
    bestBid,
    bestAsk,
    midPrice:  (bestBid + bestAsk) / 2,
    spread:    bestAsk - bestBid,
    liquidity: bidLiq + askLiq,
  };
}

function trackPrice(tokenId, midPrice) {
  if (!priceHistory[tokenId]) priceHistory[tokenId] = [];
  const h = priceHistory[tokenId];
  h.push(midPrice);
  if (h.length > 4) h.shift();
  return h.length < 2 ? 0 : ((midPrice - h[0]) / h[0]) * 100;
}

// ── Order placement ────────────────────────────────────────────────────────
async function placeOrder({ tokenId, side, price, sizeUsd }) {
  try {
    const tickSize = await client.getTickSize(tokenId).catch(() => "0.01");
    const size     = parseFloat((sizeUsd / price).toFixed(2));
    const resp     = await client.createAndPostOrder(
      { tokenID: tokenId, price, size, side, feeRateBps: 0, nonce: 0 },
      { tickSize, negRisk: false },
      OrderType.GTC
    );
    if (resp.success === false) {
      log(`Ордер отклонён: ${resp.errorMsg}`, "WARN");
      return null;
    }
    return resp;
  } catch (e) {
    log(`Ошибка ордера: ${e.message?.slice(0, 120)}`, "ERROR");
    return null;
  }
}

// ── Position management ────────────────────────────────────────────────────
async function managePosition(yesId, data, minLeft, title) {
  const pos    = positions[yesId];
  const pnlPct = ((data.midPrice - pos.entryPrice) / pos.entryPrice) * 100;

  if (minLeft <= 1) {
    log(`${title.slice(0, 35)} ДЕДЛАЙН — закрываю`, "WARN");
    const r = await placeOrder({ tokenId: yesId, side: Side.SELL, price: data.bestBid * 0.98, sizeUsd: CONFIG.ORDER_SIZE_USD });
    if (r) { delete positions[yesId]; log(`Закрыто по дедлайну | PnL: ${pnlPct.toFixed(1)}%`, "TRADE"); }
    return;
  }
  if (pnlPct >= CONFIG.EXIT_PROFIT_PCT) {
    log(`TP +${pnlPct.toFixed(1)}%`, "TRADE");
    const r = await placeOrder({ tokenId: yesId, side: Side.SELL, price: data.bestBid * 0.99, sizeUsd: CONFIG.ORDER_SIZE_USD });
    if (r) { delete positions[yesId]; log(`Закрыто (TP)`, "TRADE"); }
    return;
  }
  if (pnlPct <= -CONFIG.STOP_LOSS_PCT) {
    log(`SL ${pnlPct.toFixed(1)}%`, "WARN");
    const r = await placeOrder({ tokenId: yesId, side: Side.SELL, price: data.bestBid * 0.98, sizeUsd: CONFIG.ORDER_SIZE_USD });
    if (r) { delete positions[yesId]; log(`Закрыто (SL)`, "WARN"); }
    return;
  }
  log(`${title.slice(0, 35)} | Держу PnL:${pnlPct.toFixed(1)}%`, "INFO");
}

// ── Entry logic ────────────────────────────────────────────────────────────
async function processMarket({ yesId, minLeft, title }) {
  const book = await client.getOrderBook(yesId).catch(() => null);
  if (!book) { log(`Нет стакана: ${title.slice(0, 30)}`); return; }

  const data = analyzeBook(book);
  if (!data) { log(`Пустой стакан: ${title.slice(0, 30)}`); return; }

  const { bestBid, bestAsk, midPrice, spread, liquidity } = data;
  const move = trackPrice(yesId, midPrice);

  log(`${title.slice(0, 38)} | YES:${midPrice.toFixed(3)} спред:${spread.toFixed(3)} ликв:$${liquidity.toFixed(0)} ${minLeft.toFixed(1)}мин`);

  if (positions[yesId]) {
    await managePosition(yesId, data, minLeft, title);
    return;
  }

  // Entry checks
  if (spread < CONFIG.MIN_SPREAD || spread > CONFIG.MAX_SPREAD) {
    log(`Спред вне диапазона: ${spread.toFixed(3)}`); return;
  }
  if (liquidity < CONFIG.MIN_LIQUIDITY) {
    log(`Мало ликвидности: $${liquidity.toFixed(0)}`); return;
  }
  if (minLeft < CONFIG.ENTRY_WINDOW_MIN) {
    log(`Мало времени: ${minLeft.toFixed(1)}мин`); return;
  }

  // Signal: buy underdog (<48%) or sell favourite (>52%)
  if (midPrice < 0.48) {
    const price = parseFloat((bestAsk * 1.005).toFixed(4));
    log(`СИГНАЛ BUY YES @ ${price} вер:${(midPrice * 100).toFixed(1)}% движ:${move.toFixed(1)}%`, "SIGNAL");
    const r = await placeOrder({ tokenId: yesId, side: Side.BUY, price, sizeUsd: CONFIG.ORDER_SIZE_USD });
    if (r) { positions[yesId] = { entryPrice: price, side: "BUY" }; log(`Открыто BUY | id:${r.orderID?.slice(0, 8)}`, "TRADE"); }
  } else if (midPrice > 0.52) {
    const price = parseFloat((bestBid * 0.995).toFixed(4));
    log(`СИГНАЛ SELL YES @ ${price} вер:${(midPrice * 100).toFixed(1)}% движ:${move.toFixed(1)}%`, "SIGNAL");
    const r = await placeOrder({ tokenId: yesId, side: Side.SELL, price, sizeUsd: CONFIG.ORDER_SIZE_USD });
    if (r) { positions[yesId] = { entryPrice: price, side: "SELL" }; log(`Открыто SELL | id:${r.orderID?.slice(0, 8)}`, "TRADE"); }
  } else {
    log(`Нейтрально ${(midPrice * 100).toFixed(1)}% — жду отклонения`);
  }
}

// ── Main loop ──────────────────────────────────────────────────────────────
async function run() {
  log(`BTC 5min Bot | ${wallet.address}`);
  log(`TP:+${CONFIG.EXIT_PROFIT_PCT}% SL:-${CONFIG.STOP_LOSS_PCT}% $${CONFIG.ORDER_SIZE_USD}/сделка | спред ${CONFIG.MIN_SPREAD}-${CONFIG.MAX_SPREAD}`);

  // Check balance
  try {
    const bal = await client.getBalanceAllowance({ asset_type: "COLLATERAL" });
    const usdc = parseFloat(bal?.balance ?? 0) / 1e6;
    log(`USDC баланс: $${usdc.toFixed(2)}`);
    if (usdc < CONFIG.ORDER_SIZE_USD) {
      log(`⚠️  Недостаточно USDC для торговли (нужно минимум $${CONFIG.ORDER_SIZE_USD})`, "WARN");
      log(`Пополни адрес: ${wallet.address} (Polygon USDC)`, "WARN");
    }
  } catch (e) {
    log(`Баланс не получен: ${e.message?.slice(0, 80)}`, "WARN");
  }

  const cycle = async () => {
    try {
      const markets = await findBtcMarkets();
      if (markets.length === 0) {
        log("Жду BTC 5min рынок...");
        return;
      }
      const active = markets.filter(m => m.minLeft >= 0.5 && m.minLeft <= 6);
      log(`BTC рынков: ${markets.length} | Активных: ${active.length}`);
      for (const m of active) await processMarket(m);
    } catch (e) {
      log(`Цикл: ${e.message?.slice(0, 120)}`, "ERROR");
    }
  };

  await cycle();
  setInterval(cycle, CONFIG.POLL_INTERVAL_MS);
}

run().catch(e => { console.error(e.message); process.exit(1); });
