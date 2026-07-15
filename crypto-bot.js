require("dotenv").config({ quiet: true });

const { ClobClient, SignatureTypeV2: SignatureType, Side, OrderType } = require("@polymarket/clob-client-v2");
const { Wallet } = require("ethers");
const axios      = require("axios");
const fs         = require("fs");
const { HttpsProxyAgent } = require("https-proxy-agent");

// Route через прокси — CLOB геоблокирует IP сервера напрямую
const _proxyUrl = process.env.HTTPS_PROXY || "http://fbLDAPzHZtnUbdi:63EhD0HlIrVkVHi@92.114.93.130:43738";
const _proxyAgent = new HttpsProxyAgent(_proxyUrl);
axios.defaults.httpsAgent = _proxyAgent;
axios.defaults.proxy = false;

// ══════════════════════════════════════════════════════════════════════════════
//  CONFIG
// ══════════════════════════════════════════════════════════════════════════════
const CFG = {
  // Ставки
  BET_PCT:           0.10,    // 10% баланса на ставку
  MIN_BET_USD:       0.50,
  LOW_BALANCE_USD:   10.00,
  LOW_BALANCE_BET:   1.00,

  // Сигнал
  MIN_SCORE:         0.68,    // мин. вероятность Up для ставки
  SCORE_WEIGHTS: {
    markov:   0.35,
    momentum: 0.30,
    rsi:      0.20,
    volume:   0.15,
  },

  // Timing
  PRE_TRADE_SEC:     75,      // ставим за 75 сек до старта окна
  CANDLES:           60,      // 60 1-мин свечей Binance

  // Сессия: 07:00–23:00 UTC
  SESSION_START_UTC: 7,
  SESSION_END_UTC:   23,

  // Позиции
  MAX_OPEN_POSITIONS: 5,

  // Orderbook
  MAX_SPREAD:        0.10,    // макс. спред
  MIN_BID:           0.03,
  MAX_ASK:           0.97,

  // Retry fetching market before window
  MARKET_RETRIES:    4,
  MARKET_RETRY_MS:   12_000,
};

// ══════════════════════════════════════════════════════════════════════════════
//  INIT
// ══════════════════════════════════════════════════════════════════════════════
const wallet = new Wallet(
  process.env.PRIVATE_KEY?.startsWith("0x") ? process.env.PRIVATE_KEY : "0x" + (process.env.PRIVATE_KEY || "")
);
const signer = {
  address:        wallet.address,
  getAddress:     () => Promise.resolve(wallet.address),
  _signTypedData: (d, t, v) => wallet.signTypedData(d, t, v),
  signMessage:    (m) => wallet.signMessage(m),
};
const clobCreds    = { key: process.env.CLOB_API_KEY, secret: process.env.CLOB_SECRET, passphrase: process.env.CLOB_PASSPHRASE };
const clob = new ClobClient({
  host: "https://clob.polymarket.com",
  chain: 137,
  signer,
  creds: clobCreds,
  signatureType: SignatureType.POLY_EOA,
});

// ══════════════════════════════════════════════════════════════════════════════
//  STATE
// ══════════════════════════════════════════════════════════════════════════════
const POSITIONS_FILE = "/root/polymarket-bot/crypto-positions.json";
const positions      = {};   // slug → position
let   currentBalance = 0;
let   tradesCount    = 0;
let   wins = 0, losses = 0;

// ══════════════════════════════════════════════════════════════════════════════
//  LOGGING
// ══════════════════════════════════════════════════════════════════════════════
function log(msg, lvl = "INFO") {
  const ts    = new Date().toISOString().slice(11, 19);
  const icons = { INFO:"[INFO]", WARN:"[WARN]", ERROR:"[ERR ]", TRADE:"[TRADE]", STAT:"[STAT]", SIGNAL:"[SIG]" };
  console.log(`[${ts}] ${icons[lvl] || "[INFO]"} ${msg}`);
}

// ══════════════════════════════════════════════════════════════════════════════
//  POSITIONS
// ══════════════════════════════════════════════════════════════════════════════
function savePositions() {
  try { fs.writeFileSync(POSITIONS_FILE, JSON.stringify(positions, null, 2)); }
  catch (e) { log(`Save error: ${e.message}`, "WARN"); }
}

function loadPositions() {
  try {
    if (fs.existsSync(POSITIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(POSITIONS_FILE, "utf8"));
      Object.assign(positions, data);
      const n = Object.keys(data).length;
      if (n > 0) log(`Restored ${n} positions`);
    }
  } catch (e) { log(`Load error: ${e.message}`, "WARN"); }
}

// ══════════════════════════════════════════════════════════════════════════════
//  TIMING
// ══════════════════════════════════════════════════════════════════════════════
function getNextWindowTs() {
  // Следующий 5-мин timestamp (Unix секунды)
  // Убеждаемся что момент ставки (windowTs - PRE_TRADE_SEC) минимум 30 сек в будущем
  const now = Date.now() / 1000;
  const minWindowTs = now + CFG.PRE_TRADE_SEC + 30;
  return Math.ceil(minWindowTs / 300) * 300;
}

function msUntilTrade(windowTs) {
  const tradeAtMs = (windowTs - CFG.PRE_TRADE_SEC) * 1000;
  return Math.max(0, tradeAtMs - Date.now());
}

function inSession() {
  const h = new Date().getUTCHours();
  return h >= CFG.SESSION_START_UTC && h < CFG.SESSION_END_UTC;
}

// ══════════════════════════════════════════════════════════════════════════════
//  BINANCE
// ══════════════════════════════════════════════════════════════════════════════
async function getCandles(symbol, limit = CFG.CANDLES) {
  const r = await axios.get("https://api.binance.com/api/v3/klines", {
    params: { symbol, interval: "1m", limit }, timeout: 8000,
  });
  return r.data.map(c => ({
    open:   parseFloat(c[1]),
    high:   parseFloat(c[2]),
    low:    parseFloat(c[3]),
    close:  parseFloat(c[4]),
    volume: parseFloat(c[5]),
  }));
}

// ══════════════════════════════════════════════════════════════════════════════
//  MARKOV ORDER-2
//  Состояния: U(>0.05%), D(<-0.05%), F(флэт) — порог ниже для 1-мин свечей
// ══════════════════════════════════════════════════════════════════════════════
function candleState(prev, curr) {
  const chg = (curr.close - prev.close) / prev.close;
  if (chg >  0.0005) return "U";
  if (chg < -0.0005) return "D";
  return "F";
}

function buildMarkov(candles) {
  const trans = {};
  for (let i = 2; i < candles.length; i++) {
    const s1 = candleState(candles[i - 3] || candles[i - 2], candles[i - 2]);
    const s2 = candleState(candles[i - 2], candles[i - 1]);
    const s3 = candleState(candles[i - 1], candles[i]);
    const key = `${s1}${s2}`;
    if (!trans[key]) trans[key] = { U: 0, D: 0, F: 0, total: 0 };
    trans[key][s3]++;
    trans[key].total++;
  }
  return trans;
}

function markovPredict(candles, trans) {
  const n   = candles.length;
  const s1  = candleState(candles[n - 3], candles[n - 2]);
  const s2  = candleState(candles[n - 2], candles[n - 1]);
  const key = `${s1}${s2}`;
  const row = trans[key];
  if (!row || row.total < 5) return { pUp: 0.33, pDown: 0.33, pFlat: 0.34, key, n: 0 };
  return { pUp: row.U / row.total, pDown: row.D / row.total, pFlat: row.F / row.total, key, n: row.total };
}

// ══════════════════════════════════════════════════════════════════════════════
//  RSI (14)
// ══════════════════════════════════════════════════════════════════════════════
function calcRSI(candles, period = 14) {
  if (candles.length < period + 1) return 50;
  const closes = candles.map(c => c.close);
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains  += diff;
    else          losses -= diff;
  }
  if (losses === 0) return 100;
  return 100 - (100 / (1 + gains / losses));
}

// ══════════════════════════════════════════════════════════════════════════════
//  COMPOSITE SCORE for Up/Down 5-min binary
//  Returns { upScore 0..1, direction "UP"|"DOWN"|null, details }
// ══════════════════════════════════════════════════════════════════════════════
function compositeScore(candles) {
  const W = CFG.SCORE_WEIGHTS;
  const n = candles.length;

  // 1. Марков: pUp vs pDown из недавних переходов
  const trans = buildMarkov(candles);
  const pred  = markovPredict(candles, trans);
  const denom = pred.pUp + pred.pDown || 1;
  const markovScore = pred.pUp / denom;  // 0..1, >0.5 = bullish

  // 2. Momentum: средняя свеча за последние 5 баров
  const last5 = candles.slice(-5);
  const avgChg = last5.reduce((sum, c) => sum + (c.close - c.open) / c.open, 0) / 5;
  // ±0.2% = сильное движение → нормируем в 0..1
  const momentumScore = Math.max(0, Math.min(1, (avgChg / 0.002 + 1) / 2));

  // 3. RSI: перекупленность/перепроданность
  const rsi = calcRSI(candles);
  let rsiScore;
  if (rsi < 30)      rsiScore = 0.80;   // перепроданность → отскок вверх
  else if (rsi > 70) rsiScore = 0.20;   // перекупленность → откат вниз
  else               rsiScore = 0.5 + (rsi - 50) / 100;  // линейно 0.4..0.6

  // 4. Volume: высокий объём подтверждает текущий тренд
  const vols   = candles.map(c => c.volume);
  const avgVol = vols.slice(-10, -1).reduce((a, b) => a + b, 0) / 9 || 1;
  const volRatio = vols[n - 1] / avgVol;
  // Volume усиливает momentum-сигнал
  const volumeScore = momentumScore >= 0.5
    ? 0.5 + Math.min(0.4, (volRatio - 1) * 0.2)
    : 0.5 - Math.min(0.4, (volRatio - 1) * 0.2);

  const upScore = markovScore  * W.markov
                + momentumScore * W.momentum
                + rsiScore      * W.rsi
                + volumeScore   * W.volume;

  const direction = upScore >= CFG.MIN_SCORE          ? "UP"
                  : upScore <= (1 - CFG.MIN_SCORE)    ? "DOWN"
                  : null;

  return {
    upScore,
    direction,
    details: {
      markovKey: pred.key,
      pUp:       (pred.pUp * 100).toFixed(0),
      pDown:     (pred.pDown * 100).toFixed(0),
      markovN:   pred.n,
      avgChg:    (avgChg * 100).toFixed(3) + "%",
      rsi:       rsi.toFixed(1),
      volRatio:  volRatio.toFixed(2),
      price:     candles[n - 1].close,
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════════
//  GAMMA API
// ══════════════════════════════════════════════════════════════════════════════
async function fetchMarketBySlug(slug) {
  const r = await axios.get("https://gamma-api.polymarket.com/markets", {
    params: { slug }, timeout: 10000,
  });
  const data = r.data;
  const m    = Array.isArray(data) ? data[0] : data;
  if (!m || !m.id) return null;

  const raw  = m.clobTokenIds || m.tokens || "[]";
  const toks = typeof raw === "string" ? JSON.parse(raw) : raw;

  return {
    id:       m.id,
    slug:     m.slug,
    question: m.question || slug,
    upId:     toks[0] || null,    // Up-токен (=YES side)
    downId:   toks[1] || null,    // Down-токен
    endDate:  m.endDate,
    endMs:    m.endDate ? new Date(m.endDate).getTime() : 0,
    volume:   parseFloat(m.volume || 0),
    closed:   m.closed === true,
    negRisk:  m.negRisk === true,
  };
}

async function fetchMarketWithRetry(slug) {
  for (let i = 0; i < CFG.MARKET_RETRIES; i++) {
    try {
      const m = await fetchMarketBySlug(slug);
      if (m && m.upId) return m;
    } catch {}
    if (i < CFG.MARKET_RETRIES - 1) {
      log(`Market not ready, retry ${i + 1}/${CFG.MARKET_RETRIES} in ${CFG.MARKET_RETRY_MS / 1000}s…`);
      await new Promise(r => setTimeout(r, CFG.MARKET_RETRY_MS));
    }
  }
  return null;
}

// ══════════════════════════════════════════════════════════════════════════════
//  BALANCE / BOOK
// ══════════════════════════════════════════════════════════════════════════════
async function getBalance() {
  try {
    const bal = await clob.getBalanceAllowance({ asset_type: "COLLATERAL" });
    const raw = parseFloat(bal?.balance ?? 0);
    return raw > 1000 ? raw / 1e6 : raw;
  } catch { return currentBalance; }
}

async function getBook(tokenId) {
  try {
    const [buyR, sellR] = await Promise.all([
      axios.get("https://clob.polymarket.com/price", { params: { token_id: tokenId, side: "buy"  }, timeout: 6000 }),
      axios.get("https://clob.polymarket.com/price", { params: { token_id: tokenId, side: "sell" }, timeout: 6000 }),
    ]);
    const bestAsk = parseFloat(buyR.data?.price  ?? 1);
    const bestBid = parseFloat(sellR.data?.price ?? 0);
    const spread  = bestAsk - bestBid;
    const liq     = spread <= CFG.MAX_SPREAD && bestBid >= CFG.MIN_BID && bestAsk <= CFG.MAX_ASK;
    return { bestBid, bestAsk, spread, liq };
  } catch { return null; }
}

// ══════════════════════════════════════════════════════════════════════════════
//  EXECUTE TRADE
//  UP  → BUY  upId (token[0])
//  DOWN → SELL upId (short YES = long DOWN)
// ══════════════════════════════════════════════════════════════════════════════
async function executeTrade(market, direction, bk) {
  const entrySide = direction === "UP" ? Side.BUY : Side.SELL;
  const tokenId   = market.upId;
  const price = direction === "UP"
    ? Math.min(parseFloat((bk.bestAsk * 1.005).toFixed(4)), 0.95)
    : Math.max(parseFloat((bk.bestBid * 0.995).toFixed(4)), 0.05);

  const betUsd = currentBalance < CFG.LOW_BALANCE_USD
    ? CFG.LOW_BALANCE_BET
    : Math.max(CFG.MIN_BET_USD, parseFloat((currentBalance * CFG.BET_PCT).toFixed(2)));

  try {
    const tickSize = await clob.getTickSize(tokenId).catch(() => "0.01");
    const size     = parseFloat((betUsd / price).toFixed(2));
    const resp     = await clob.createAndPostOrder(
      { tokenID: tokenId, price, size, side: entrySide },
      { tickSize, negRisk: market.negRisk },
      OrderType.GTC
    );
    if (resp.success === false || resp.errorMsg || resp.error) {
      log(`Order rejected: ${resp.errorMsg || resp.error || JSON.stringify(resp).slice(0, 80)}`, "WARN");
      return false;
    }

    positions[market.slug] = {
      direction, tokenId, size, entrySide, price,
      slug: market.slug, negRisk: market.negRisk,
      endDate: market.endDate, endMs: market.endMs,
      time: Date.now(),
    };
    savePositions();
    tradesCount++;
    currentBalance = await getBalance();
    log(`BET [${direction}] ${size.toFixed(2)} shares @ ${price} ($${betUsd}) | bal: $${currentBalance.toFixed(2)}`, "TRADE");
    log(`  Market: https://polymarket.com/event/${market.slug}`, "TRADE");
    log(`  Ends: ${market.endDate}`, "TRADE");
    return true;
  } catch (e) {
    log(`Order error: ${e.message?.slice(0, 100)}`, "ERROR");
    return false;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  POSITION MONITOR — ждём разрешения 5-мин рынков (не нужно вручную закрывать)
// ══════════════════════════════════════════════════════════════════════════════
async function checkPositions() {
  const slugs = Object.keys(positions);
  if (!slugs.length) return;

  const now = Date.now();
  for (const slug of slugs) {
    const pos = positions[slug];
    if (!pos.endMs || now < pos.endMs + 15_000) continue;

    try {
      const m = await fetchMarketBySlug(slug);

      // Если не можем получить рынок — удаляем через 10 мин после endDate
      if (!m) {
        if (now > pos.endMs + 600_000) {
          log(`Position ${slug} stale, removing`, "WARN");
          delete positions[slug];
          savePositions();
        }
        continue;
      }
      if (!m.closed) continue;

      // Рынок закрыт — определяем результат по цене Up-токена
      const bk = await getBook(pos.tokenId);
      const mid = bk ? (bk.bestBid + bk.bestAsk) / 2 : null;

      let result = "unknown";
      if (mid !== null) {
        const upWon = mid > 0.75;
        if (pos.direction === "UP")   result = upWon ? "WIN" : "LOSS";
        else                          result = upWon ? "LOSS" : "WIN";  // DOWN bet = sell UP token
      }

      if (result === "WIN") wins++;
      else if (result === "LOSS") losses++;

      const total = wins + losses;
      const winPct = total > 0 ? Math.round(wins / total * 100) : 0;
      log(`RESOLVED [${pos.direction}] → ${result} | W:${wins} L:${losses} (${winPct}% win rate)`, "TRADE");
      delete positions[slug];
      savePositions();
      currentBalance = await getBalance();
      log(`Balance after settle: $${currentBalance.toFixed(2)}`);
    } catch (e) {
      log(`Monitor ${slug}: ${e.message?.slice(0, 60)}`, "WARN");
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  TRADE WINDOW — один 5-мин рынок
// ══════════════════════════════════════════════════════════════════════════════
async function tradeWindow(windowTs) {
  const windowTime = new Date(windowTs * 1000).toISOString().slice(11, 16);

  if (!inSession()) {
    log(`Outside session (${CFG.SESSION_START_UTC}–${CFG.SESSION_END_UTC} UTC), skip ${windowTime}`);
    return;
  }
  if (Object.keys(positions).length >= CFG.MAX_OPEN_POSITIONS) {
    log(`Max positions (${CFG.MAX_OPEN_POSITIONS}) reached, skip ${windowTime}`);
    return;
  }

  // Проверяем обе монеты: BTC и ETH
  const assets = [
    { symbol: "BTCUSDT", slugFn: ts => `btc-updown-5m-${ts}` },
    { symbol: "ETHUSDT", slugFn: ts => `eth-updown-5m-${ts}` },
  ];

  for (const asset of assets) {
    const slug = asset.slugFn(windowTs);
    log(`=== ${windowTime} UTC | ${slug} ===`);

    // 1. Рынок (с ретраями)
    const market = await fetchMarketWithRetry(slug);
    if (!market) {
      log(`Market not found: ${slug}`, "WARN");
      continue;
    }
    if (market.closed) { log(`Market already closed: ${slug}`, "WARN"); continue; }

    // 2. Уже в позиции?
    if (positions[slug]) { log(`Already in position for ${slug}`); continue; }

    // 3. Свечи Binance
    let candles;
    try { candles = await getCandles(asset.symbol); }
    catch (e) { log(`Binance ${asset.symbol}: ${e.message?.slice(0, 50)}`, "WARN"); continue; }
    if (!candles || candles.length < 20) { log("Not enough candle data", "WARN"); continue; }

    // 4. Сигнал
    const { upScore, direction, details } = compositeScore(candles);
    log(`${asset.symbol.replace("USDT","")} $${details.price?.toLocaleString()} | Markov [${details.markovKey}] U:${details.pUp}% D:${details.pDown}% (n=${details.markovN})`);
    log(`Momentum: ${details.avgChg} | RSI: ${details.rsi} | Vol: ${details.volRatio}x | Score: ${(upScore*100).toFixed(0)}% → ${direction || "NO SIGNAL"}`, "SIGNAL");

    if (!direction) {
      log(`Score ${(upScore*100).toFixed(0)}% — no signal (need ≥${CFG.MIN_SCORE*100}% or ≤${(1-CFG.MIN_SCORE)*100}%)`);
      continue;
    }

    // 5. Ликвидность
    const bk = await getBook(market.upId);
    if (!bk) { log("No orderbook data", "WARN"); continue; }
    if (!bk.liq) {
      log(`Insufficient liquidity — bid: ${bk.bestBid} ask: ${bk.bestAsk} spread: ${bk.spread.toFixed(3)}`);
      continue;
    }

    // 6. Объём рынка
    if (market.volume < 50) { log(`Low volume: $${market.volume}`, "WARN"); continue; }

    // 7. Ставка
    const ok = await executeTrade(market, direction, bk);
    if (ok && Object.keys(positions).length >= CFG.MAX_OPEN_POSITIONS) break;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  SCHEDULER — каждые 5 мин за PRE_TRADE_SEC секунд до нового окна
// ══════════════════════════════════════════════════════════════════════════════
function scheduleNextTrade() {
  const windowTs = getNextWindowTs();
  const delay    = msUntilTrade(windowTs);
  const fireAt   = new Date((windowTs - CFG.PRE_TRADE_SEC) * 1000).toISOString().slice(11, 19);

  log(`Next window: ${new Date(windowTs * 1000).toISOString().slice(11, 16)} UTC | Trade at: ${fireAt} UTC (in ${Math.round(delay/1000)}s)`);

  setTimeout(async () => {
    try {
      await tradeWindow(windowTs);
    } catch (e) {
      log(`Window error: ${e.message}`, "ERROR");
    }
    scheduleNextTrade();
  }, delay);
}

// ══════════════════════════════════════════════════════════════════════════════
//  MAIN
// ══════════════════════════════════════════════════════════════════════════════
async function main() {
  console.log("╔══════════════════════════════════════════════════════════╗");
  console.log("║   BTC/ETH 5-min Up/Down Bot — Polymarket                 ║");
  console.log("║   Strategy: Markov-2 + Momentum + RSI + Volume           ║");
  console.log("╚══════════════════════════════════════════════════════════╝");

  loadPositions();
  currentBalance = await getBalance();
  log(`Balance: $${currentBalance.toFixed(2)} | Bet: ${currentBalance < CFG.LOW_BALANCE_USD ? `$${CFG.LOW_BALANCE_BET} fixed` : `${CFG.BET_PCT*100}% (~$${(currentBalance * CFG.BET_PCT).toFixed(2)})`}`);
  log(`Session: ${CFG.SESSION_START_UTC}:00–${CFG.SESSION_END_UTC}:00 UTC | Signal threshold: ${CFG.MIN_SCORE*100}%`);

  // Мониторинг позиций каждые 30 сек
  setInterval(() => checkPositions().catch(e => log(`checkPositions: ${e.message?.slice(0,60)}`, "WARN")), 30_000);

  // Статистика каждые 10 мин
  setInterval(async () => {
    try {
      currentBalance = await getBalance();
      const total = wins + losses;
      const winPct = total > 0 ? Math.round(wins / total * 100) : 0;
      log(`BAL: $${currentBalance.toFixed(2)} | Trades: ${tradesCount} | W/L: ${wins}/${losses} (${winPct}%) | Open: ${Object.keys(positions).length}`, "STAT");
    } catch (e) { log(`stats: ${e.message?.slice(0,60)}`, "WARN"); }
  }, 600_000);

  // Запуск
  scheduleNextTrade();
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });
