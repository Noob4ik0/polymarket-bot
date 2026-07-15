require("dotenv").config({ quiet: true });

const { ClobClient, SignatureTypeV2: SignatureType, Side, OrderType } = require("@polymarket/clob-client-v2");
const Anthropic  = require("@anthropic-ai/sdk").default || require("@anthropic-ai/sdk");
const Parser     = require("rss-parser");
const { Wallet } = require("ethers");
const axios      = require("axios");
const { execSync } = require("child_process");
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
  BET_PCT:            0.10,     // 10% of current balance per trade
  MIN_BET_USD:        0.50,     // minimum bet regardless of balance
  LOW_BALANCE_USD:    10.00,    // if balance drops below this, fix bet at LOW_BALANCE_BET
  LOW_BALANCE_BET:    1.00,     // fixed bet size when balance is low
  TAKE_PROFIT:        0.30,     // close position at +30%
  STOP_LOSS:          0.40,     // close position at -40%
  POSITION_CHECK_MS:  30_000,   // check TP/SL every 30 sec
  MIN_CONFIDENCE:     0.72,     // Claude confidence threshold
  MIN_MATCH_SCORE:    0.22,     // keyword match to trigger Claude
  MAX_PRICE_YES:      0.93,     // don't BUY YES if already >93%
  MIN_PRICE_YES:      0.07,     // don't BUY YES if already <7%
  MIN_LIQUIDITY:      200,
  MAX_SPREAD:         0.25,
  MIN_HOURS_EXPIRY:   0.25,     // at least 15 min remaining
  MARKET_REFRESH_MS:  300_000,  // refresh markets every 5 min
  POLL_INTERVAL_MS:   12_000,   // poll news every 12 sec
  NEWS_MAX_AGE_MIN:   8,        // ignore news older than 8 min
  COOLDOWN_MS:        180_000,  // 3 min cooldown per market
  MAX_OPEN_POSITIONS: 5,
};

// ══════════════════════════════════════════════════════════════════════════════
//  NEWS SOURCES  (working feeds verified)
// ══════════════════════════════════════════════════════════════════════════════
const FEEDS = [
  // ПОЛИТИКА / ГЕОПОЛИТИКА
  { name: "BBC News",        url: "https://feeds.bbci.co.uk/news/rss.xml",                         cat: "politics"    },
  { name: "BBC World",       url: "https://feeds.bbci.co.uk/news/world/rss.xml",                   cat: "geopolitics" },
  { name: "Guardian World",  url: "https://www.theguardian.com/world/rss",                         cat: "geopolitics" },
  { name: "Al Jazeera",      url: "https://www.aljazeera.com/xml/rss/all.xml",                     cat: "geopolitics" },
  { name: "AP US Politics",  url: "https://news.yahoo.com/rss/politics",                           cat: "politics"    },

  // КРИПТОВАЛЮТА
  { name: "Cointelegraph",   url: "https://cointelegraph.com/rss",                                 cat: "crypto"      },
  { name: "CoinDesk",        url: "https://www.coindesk.com/arc/outboundfeeds/rss/",               cat: "crypto"      },
  { name: "Decrypt",         url: "https://decrypt.co/feed",                                       cat: "crypto"      },
  { name: "The Block",       url: "https://www.theblock.co/rss.xml",                               cat: "crypto"      },
  { name: "CryptoPanic",     url: "https://cryptopanic.com/news/rss/",                             cat: "crypto"      },

  // ФИНАНСЫ / ЭКОНОМИКА
  { name: "CNBC Finance",    url: "https://www.cnbc.com/id/100003114/device/rss/rss.html",         cat: "finance"     },
  { name: "CNBC Economy",    url: "https://www.cnbc.com/id/20910258/device/rss/rss.html",          cat: "economy"     },
  { name: "Yahoo Finance",   url: "https://finance.yahoo.com/news/rssindex",                       cat: "finance"     },
  { name: "Bloomberg Mkt",   url: "https://feeds.bloomberg.com/markets/news.rss",                  cat: "finance"     },
  { name: "Investopedia",    url: "https://www.investopedia.com/feedbuilder/feed/getfeed/?feedName=rss_headline", cat: "economy" },

  // СПОРТ (ESPN/Sky возвращают 403 — используем альтернативы)
  { name: "BBC Sport",       url: "https://feeds.bbci.co.uk/sport/rss.xml",                        cat: "sports"      },
  { name: "Guardian Sport",  url: "https://www.theguardian.com/sport/rss",                         cat: "sports"      },
  { name: "Yahoo Sports",    url: "https://sports.yahoo.com/rss/",                                  cat: "sports"      },

  // КИБЕРСПОРТ
  { name: "Esports.net",     url: "https://esports.net/feed/",                                     cat: "esports"     },
  { name: "Liquipedia",      url: "https://talkesport.com/feed/",                                  cat: "esports"     },

  // ТЕХНОЛОГИИ
  { name: "TechCrunch",      url: "https://techcrunch.com/feed/",                                  cat: "tech"        },
  { name: "The Verge",       url: "https://www.theverge.com/rss/index.xml",                        cat: "tech"        },
  { name: "Ars Technica",    url: "https://feeds.arstechnica.com/arstechnica/index",               cat: "tech"        },
  { name: "Hacker News",     url: "https://news.ycombinator.com/rss",                              cat: "tech"        },

  // КУЛЬТУРА / РАЗВЛЕЧЕНИЯ
  { name: "BBC Ents",        url: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml",  cat: "culture"     },
  { name: "Variety",         url: "https://variety.com/feed/",                                     cat: "culture"     },

  // ПОГОДА / СТИХИИ
  { name: "NWS Alerts",      url: "https://alerts.weather.gov/cap/us.php?x=1",                     cat: "weather"     },
  { name: "Reuters Science", url: "https://feeds.reuters.com/reuters/scienceNews",                 cat: "weather"     },

  // REUTERS
  { name: "Reuters Top",     url: "https://feeds.reuters.com/reuters/topNews",                     cat: "politics"    },
  { name: "Reuters Biz",     url: "https://feeds.reuters.com/reuters/businessNews",                cat: "finance"     },
  { name: "Reuters World",   url: "https://feeds.reuters.com/reuters/worldNews",                   cat: "geopolitics" },

  // AP NEWS
  { name: "AP Top News",     url: "https://feeds.apnews.com/rss/apf-topnews",                     cat: "politics"    },
  { name: "AP Politics",     url: "https://feeds.apnews.com/rss/apf-politics",                    cat: "politics"    },
  { name: "AP Finance",      url: "https://feeds.apnews.com/rss/apf-business",                    cat: "finance"     },

  // ПОЛИТИКА США
  { name: "Fox News Pol",    url: "https://moxie.foxnews.com/google-publisher/politics.xml",      cat: "politics"    },
  { name: "Politico",        url: "https://rss.politico.com/congress.xml",                         cat: "politics"    },
  { name: "Axios",           url: "https://api.axios.com/feed/",                                   cat: "politics"    },

  // МЕЖДУНАРОДНЫЕ
  { name: "Sky News",        url: "https://feeds.skynews.com/feeds/rss/world.xml",                cat: "geopolitics" },
  { name: "France24",        url: "https://www.france24.com/en/rss",                               cat: "geopolitics" },
  { name: "DW World",        url: "https://rss.dw.com/rdf/rss-en-world",                          cat: "geopolitics" },

  // КРИПТО ДОПОЛНИТЕЛЬНО
  { name: "Bitcoin Mag",     url: "https://bitcoinmagazine.com/.rss/full/",                       cat: "crypto"      },
  { name: "Blockworks",      url: "https://blockworks.co/feed",                                   cat: "crypto"      },

  // СПОРТ ДОПОЛНИТЕЛЬНО
  { name: "ESPN",            url: "https://www.espn.com/espn/rss/news",                           cat: "sports"      },
  { name: "CBS Sports",      url: "https://www.cbssports.com/rss/headlines/",                     cat: "sports"      },

  // REDDIT
  { name: "Reddit WorldNews",url: "https://www.reddit.com/r/worldnews/.rss",                     cat: "geopolitics" },
  { name: "Reddit Politics", url: "https://www.reddit.com/r/politics/.rss",                      cat: "politics"    },
  { name: "Reddit Crypto",   url: "https://www.reddit.com/r/CryptoCurrency/.rss",                cat: "crypto"      },
];

// Category → keywords that help match markets
const CAT_KEYWORDS = {
  crypto:     ["bitcoin","btc","ethereum","eth","crypto","blockchain","token","defi","nft","binance","coinbase","sec","crypto"],
  politics:   ["election","president","senate","congress","vote","poll","trump","biden","democrat","republican","government","minister","prime","parliament"],
  geopolitics:["war","military","nato","russia","ukraine","china","iran","israel","nuclear","sanction","treaty","un","ceasefire","attack","invasion"],
  finance:    ["fed","rate","interest","inflation","gdp","stock","market","s&p","nasdaq","dow","earnings","ipo","merger","acquisition"],
  economy:    ["recession","growth","jobs","unemployment","gdp","trade","tariff","economy","economic"],
  sports:     ["championship","finals","tournament","match","game","win","beat","score","playoffs","world cup","super bowl","nba","nfl","mlb"],
  esports:    ["esports","gaming","tournament","league","worlds","major","champion","roster","team","valve","riot"],
  tech:       ["ai","artificial intelligence","openai","google","microsoft","apple","meta","amazon","startup","release","launch"],
  culture:    ["award","oscar","grammy","album","film","movie","box office","celebrity","singer","actor"],
  weather:    ["hurricane","tornado","earthquake","flood","storm","wildfire","disaster","emergency"],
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
const clobCreds = { key: process.env.CLOB_API_KEY, secret: process.env.CLOB_SECRET, passphrase: process.env.CLOB_PASSPHRASE };
const clob = new ClobClient({
  host: "https://clob.polymarket.com",
  chain: 137,
  signer,
  creds: clobCreds,
  signatureType: SignatureType.POLY_EOA,
});

const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

let rssParser = new Parser({ timeout: 8000, headers: { "User-Agent": "Mozilla/5.0 (compatible; NewsBot/1.0)" } });

// ══════════════════════════════════════════════════════════════════════════════
//  POSITIONS PERSISTENCE
// ══════════════════════════════════════════════════════════════════════════════
const POSITIONS_FILE = "/root/polymarket-bot/positions.json";

function savePositions() {
  try {
    fs.writeFileSync(POSITIONS_FILE, JSON.stringify(positions, null, 2));
  } catch (e) {
    log(`Ошибка сохранения позиций: ${e.message}`, "WARN");
  }
}

function loadPositions() {
  try {
    if (fs.existsSync(POSITIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(POSITIONS_FILE, "utf8"));
      Object.assign(positions, data);
      const count = Object.keys(data).length;
      if (count > 0) log(`📂 Восстановлено ${count} позиций с диска`);
    }
  } catch (e) {
    log(`Ошибка загрузки позиций: ${e.message}`, "WARN");
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  STATE
// ══════════════════════════════════════════════════════════════════════════════
let   marketCache    = [];
const seenNews       = new Set();
const positions      = {};   // marketId → { direction, tokenId, size, entrySide, entryPrice, time, negRisk }
const cooldowns      = {};
let   tradesCount    = 0;
let   signalsCount   = 0;
let   currentBalance = 0;   // live USDC balance, updated after each trade

// ══════════════════════════════════════════════════════════════════════════════
//  LOGGING
// ══════════════════════════════════════════════════════════════════════════════
function log(msg, lvl = "INFO") {
  const ts    = new Date().toLocaleTimeString("ru-RU");
  const icons = { INFO:"[INFO]", WARN:"[WARN]", ERROR:"[ERR ]", TRADE:"[TRADE]", SIGNAL:"[NEWS]", MATCH:"[MATCH]", STAT:"[STAT]" };
  console.log(`[${ts}] ${icons[lvl] || "[INFO]"} ${msg}`);
}

// ══════════════════════════════════════════════════════════════════════════════
//  KEYWORD EXTRACTION
// ══════════════════════════════════════════════════════════════════════════════
const STOPWORDS = new Set(["a","an","the","is","are","was","were","be","been","being","have","has","had","do","does","did","will","would","could","should","may","might","shall","can","of","in","on","at","to","for","with","by","from","up","about","into","through","and","but","or","nor","not","so","yet","both","either","neither","each","few","more","most","other","some","such","no","only","same","than","too","very","just","any","even","how","if","its","it","this","that","these","those","who","whom","which","what","when","where","why","all","there","their","they","he","she","him","her","his","hers","we","us","our","you","your","i","me","my"]);

function extractKeywords(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s'-]/g, " ").split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

// ══════════════════════════════════════════════════════════════════════════════
//  MARKET CACHE
// ══════════════════════════════════════════════════════════════════════════════
async function refreshMarkets() {
  try {
    // Fetch up to 2000 markets in 4 parallel requests, filter by volume≥$1000, sorted by volume desc
    const baseParams = { active:true, closed:false, limit:500, volume_num_min:1000, order_by:"-volume" };
    const [r1, r2, r3, r4] = await Promise.allSettled([
      axios.get("https://gamma-api.polymarket.com/markets", { params: { ...baseParams, offset:0    }, timeout:15000 }),
      axios.get("https://gamma-api.polymarket.com/markets", { params: { ...baseParams, offset:500  }, timeout:15000 }),
      axios.get("https://gamma-api.polymarket.com/markets", { params: { ...baseParams, offset:1000 }, timeout:15000 }),
      axios.get("https://gamma-api.polymarket.com/markets", { params: { ...baseParams, offset:1500 }, timeout:15000 }),
    ]);

    const allMarkets = [
      ...(r1.status === "fulfilled" ? r1.value.data || [] : []),
      ...(r2.status === "fulfilled" ? r2.value.data || [] : []),
      ...(r3.status === "fulfilled" ? r3.value.data || [] : []),
      ...(r4.status === "fulfilled" ? r4.value.data || [] : []),
    ];

    const now = Date.now();
    marketCache = allMarkets.filter(m => {
      const end = m.endDate;
      if (!end) return false;
      const h = (new Date(end) - now) / 3_600_000;
      return h >= CFG.MIN_HOURS_EXPIRY;
    }).map(m => {
      const end   = m.endDate;
      const hours = (new Date(end) - now) / 3_600_000;
      const raw   = m.clobTokenIds || m.tokens || "[]";
      const toks  = typeof raw === "string" ? JSON.parse(raw) : raw;
      const q     = m.question || m.title || "";
      return {
        id:       m.id || m.slug,
        question: q,
        ql:       q.toLowerCase(),
        slug:     m.slug || "",
        yesId:    toks[0] || null,
        noId:     toks[1] || null,
        hours,
        volume:   parseFloat(m.volume || m.volumeNum || 0),
        keywords: extractKeywords(q),
        negRisk:  m.negRisk === true,
      };
    }).filter(m => m.yesId)
      .sort((a, b) => b.volume - a.volume)  // most liquid first
      .slice(0, 500);                        // cap to top-500 to reduce per-cycle allocations

    log(`Рынков в кэше: ${marketCache.length} (объём ≥ $1000, сортировка по объёму)`);
  } catch (e) {
    log(`Ошибка рынков: ${e.message?.slice(0, 60)}`, "WARN");
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  MATCHING
// ══════════════════════════════════════════════════════════════════════════════
function scoreMatch(nSet, newsKws, newsLower, market, catBonus) {
  let hits = 0, partial = 0;

  for (const k of market.keywords) {
    if (nSet.has(k))                                        hits++;
    else if (k.length > 4 && newsLower.includes(k))        partial += 0.4;
    else if (k.length > 3 && market.ql.includes(k) && newsLower.split(/\s/).some(w => w.startsWith(k.slice(0,4)))) partial += 0.2;
  }

  const score = (hits + partial) / Math.sqrt(Math.max(market.keywords.length, 1) * Math.max(newsKws.length, 1));
  return Math.min(score + catBonus, 1.0);
}

function findBestMarkets(headline, desc, category) {
  const fullText = (headline + " " + desc).toLowerCase();
  const newsKws  = extractKeywords(fullText);
  const nSet     = new Set(newsKws);   // built once, reused across all markets
  const catKws   = new Set(CAT_KEYWORDS[category] || []);

  const results = [];
  for (const m of marketCache) {
    const catBonus = m.keywords.some(k => catKws.has(k)) ? 0.10 : 0;
    const score    = scoreMatch(nSet, newsKws, fullText, m, catBonus);
    if (score >= CFG.MIN_MATCH_SCORE) results.push({ market: m, score });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, 4);
}

// ══════════════════════════════════════════════════════════════════════════════
//  DIRECTION ANALYSIS
// ══════════════════════════════════════════════════════════════════════════════
const POS_WORDS = new Set(["win","wins","won","beat","beats","victory","lead","leads","rises","soars","gains","record","approved","passes","launches","achieves","confirmed","elected","agrees","deal","peace","recovered","surges","rally","growth","breakthrough","success","high","up","increase","profit","positive","advances","promoted","appointed"]);
const NEG_WORDS = new Set(["lose","lost","loses","defeated","fails","fell","drop","drops","crash","crashes","ban","banned","rejected","vetoed","collapsed","arrested","killed","died","death","war","attack","sanction","crisis","down","lower","decline","recession","default","cut","miss","missed","withdrew","fired","resign","impeach","scandal","fraud","hack","breach","withdraw"]);

async function analyzeDirection(headline, marketQuestion) {
  // 1. Try Anthropic SDK (if API key set)
  if (anthropic) {
    try {
      const msg = await anthropic.messages.create({
        model:      "claude-haiku-4-5-20251001",
        max_tokens: 80,
        messages: [{
          role:    "user",
          content: `Prediction market: "${marketQuestion}"\nNews: "${headline}"\n\nDoes this news make YES more likely? JSON only:\n{"direction":"YES"|"NO","confidence":0.50-0.99,"reason":"<10 words"}`,
        }],
      });
      const raw  = msg.content[0]?.text || "";
      const json = JSON.parse(raw.match(/\{[^}]+\}/)?.[0] || "{}");
      if (json.direction && json.confidence) {
        return { direction: json.direction, confidence: parseFloat(json.confidence), reason: json.reason || "claude-api" };
      }
    } catch (e) {
      log(`Claude API ошибка: ${e.message?.slice(0, 50)}`, "WARN");
    }
  }

  // 2. Try claude CLI (uses OAuth session on server)
  try {
    const prompt = `Prediction market: "${marketQuestion}"\nNews: "${headline}"\n\nDoes this news make YES more likely? Respond with JSON only, no explanation:\n{"direction":"YES","confidence":0.85,"reason":"brief reason"}`;
    const raw = execSync(`echo ${JSON.stringify(prompt)} | claude --print 2>/dev/null`, { timeout: 15000 }).toString().trim();
    const json = JSON.parse(raw.match(/\{[^}]+\}/)?.[0] || "{}");
    if (json.direction && json.confidence) {
      return { direction: json.direction, confidence: parseFloat(json.confidence), reason: (json.reason || "claude-cli").slice(0, 40) };
    }
  } catch (e) {
    // CLI failed, fall through to keywords
  }

  // 3. Keyword heuristic fallback
  const lower = headline.toLowerCase();
  let pos = 0, neg = 0;
  for (const w of POS_WORDS) if (lower.includes(w)) pos++;
  for (const w of NEG_WORDS) if (lower.includes(w)) neg++;
  const diff = Math.abs(pos - neg);
  return {
    direction:  pos >= neg ? "YES" : "NO",
    confidence: 0.50 + Math.min(diff * 0.08, 0.30),
    reason:     `keywords pos:${pos} neg:${neg}`,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
//  ORDER BOOK
//  Polymarket CLOB has AMM backstop orders at 0.01/0.99 which skew spread.
//  Use /price endpoint for real market buy/sell prices.
// ══════════════════════════════════════════════════════════════════════════════
async function getBook(tokenId) {
  try {
    const [buyR, sellR, midR] = await Promise.all([
      axios.get("https://clob.polymarket.com/price",    { params: { token_id: tokenId, side: "buy"  }, timeout: 6000 }),
      axios.get("https://clob.polymarket.com/price",    { params: { token_id: tokenId, side: "sell" }, timeout: 6000 }),
      axios.get("https://clob.polymarket.com/midpoint", { params: { token_id: tokenId               }, timeout: 6000 }),
    ]);
    // side=buy  → price you pay to buy YES  (ask)
    // side=sell → price you receive selling YES (bid)
    const rawAsk = parseFloat(buyR.data.price);
    const rawBid = parseFloat(sellR.data.price);
    const mid    = parseFloat(midR.data.mid);
    // Normalise: ask is always the higher price to pay
    const bestAsk = Math.max(rawAsk, rawBid);
    const bestBid = Math.min(rawAsk, rawBid);
    const spread  = bestAsk - bestBid;

    // Liquidity: fetch order book just for liq estimate
    let liq = 500; // default if book fetch fails
    try {
      const book = await clob.getOrderBook(tokenId);
      if (book?.bids?.length && book?.asks?.length) {
        const bidLiq = book.bids.slice(0,10).reduce((s,l) => {
          const p = parseFloat(l.price), sz = parseFloat(l.size);
          return (p > 0.05 && p < 0.98) ? s + sz * p : s;  // skip AMM extremes
        }, 0);
        const askLiq = book.asks.slice(0,10).reduce((s,l) => {
          const p = parseFloat(l.price), sz = parseFloat(l.size);
          return (p > 0.02 && p < 0.95) ? s + sz * p : s;
        }, 0);
        liq = bidLiq + askLiq || 500;
      }
    } catch {}

    if (!mid || mid <= 0 || mid >= 1) return null;
    return { bestBid, bestAsk, mid, spread, liq };
  } catch { return null; }
}

// ══════════════════════════════════════════════════════════════════════════════
//  BALANCE
// ══════════════════════════════════════════════════════════════════════════════
async function getBalance() {
  try {
    const bal = await clob.getBalanceAllowance({ asset_type: "COLLATERAL" });
    // v2 returns balance already in USDC units (not 1e6 scaled)
    const raw = parseFloat(bal?.balance ?? 0);
    return raw > 1000 ? raw / 1e6 : raw; // handle both scaled and unscaled
  } catch { return currentBalance; }
}

// ══════════════════════════════════════════════════════════════════════════════
//  EXIT POSITION (TP / SL)
// ══════════════════════════════════════════════════════════════════════════════
async function exitPosition(marketId, pos, reason) {
  const bk = await getBook(pos.tokenId);
  if (!bk) { log(`  Нет стакана для выхода из ${marketId}`, "WARN"); return; }

  // Exit is always the reverse side of entry
  const exitSide  = pos.entrySide === Side.BUY ? Side.SELL : Side.BUY;
  // Aggressive: cross spread to guarantee fill
  const exitPrice = exitSide === Side.SELL
    ? Math.max(parseFloat((bk.bestBid * 0.995).toFixed(4)), 0.01)
    : Math.min(parseFloat((bk.bestAsk * 1.005).toFixed(4)), 0.99);

  try {
    const tickSize = await clob.getTickSize(pos.tokenId).catch(() => "0.01");
    const resp = await clob.createAndPostOrder(
      { tokenID: pos.tokenId, price: exitPrice, size: pos.size, side: exitSide },
      { tickSize, negRisk: pos.negRisk ?? false },
      OrderType.GTC
    );
    if (resp.success === false || resp.error || resp.errorMsg) {
      log(`Выход отклонён: ${resp.errorMsg || resp.error || JSON.stringify(resp).slice(0,100)}`, "WARN");
      return;
    }
    const pnlPct  = pos.entrySide === Side.BUY
      ? (exitPrice - pos.entryPrice) / pos.entryPrice
      : (pos.entryPrice - exitPrice) / pos.entryPrice;
    const pnlUsd  = pnlPct * pos.size * pos.entryPrice;
    delete positions[marketId];
    savePositions();
    currentBalance = await getBalance();
    log(`🔒 ВЫХОД [${reason}] PnL: ${pnlPct >= 0 ? "+" : ""}${(pnlPct*100).toFixed(1)}% ($${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(3)}) | баланс: $${currentBalance.toFixed(2)}`, "TRADE");
  } catch (e) {
    log(`Ошибка выхода: ${e.message?.slice(0, 80)}`, "ERROR");
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  POSITION MONITOR — checks TP / SL every 30 sec
// ══════════════════════════════════════════════════════════════════════════════
async function checkPositions() {
  const ids = Object.keys(positions);
  if (ids.length === 0) return;

  for (const marketId of ids) {
    const pos = positions[marketId];
    const bk  = await getBook(pos.tokenId);
    if (!bk) continue;

    const currentPrice = bk.mid;
    // For BUY  positions: profit when price rises
    // For SELL positions: profit when price falls
    const pnlPct = pos.entrySide === Side.BUY
      ? (currentPrice - pos.entryPrice) / pos.entryPrice
      : (pos.entryPrice - currentPrice) / pos.entryPrice;

    log(`📊 Позиция ${pos.direction} @ ${pos.entryPrice.toFixed(3)} → ${currentPrice.toFixed(3)} | PnL: ${pnlPct >= 0 ? "+" : ""}${(pnlPct*100).toFixed(1)}%`);

    if (pnlPct >= CFG.TAKE_PROFIT) {
      log(`🎯 Take Profit +${(CFG.TAKE_PROFIT*100).toFixed(0)}% достигнут!`, "TRADE");
      await exitPosition(marketId, pos, `TP +${(pnlPct*100).toFixed(0)}%`);
    } else if (pnlPct <= -CFG.STOP_LOSS) {
      log(`🛑 Stop Loss -${(CFG.STOP_LOSS*100).toFixed(0)}% достигнут!`, "TRADE");
      await exitPosition(marketId, pos, `SL ${(pnlPct*100).toFixed(0)}%`);
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  TRADE EXECUTION
// ══════════════════════════════════════════════════════════════════════════════
async function executeTrade(market, direction, bk, headline) {
  const entrySide = direction === "YES" ? Side.BUY : Side.SELL;
  const tokenId   = market.yesId;
  // Aggressive pricing — cross the spread to fill immediately
  const price = direction === "YES"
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
    // Detect any failure: success===false, status 4xx, or error field present
    if (resp.success === false || resp.status >= 400 || resp.error || resp.errorMsg) {
      log(`Ордер отклонён: ${resp.errorMsg || resp.error || JSON.stringify(resp).slice(0,100)}`, "WARN");
      return false;
    }
    // Verify order ID was returned (real fill)
    if (!resp.orderID && !resp.orderId && !resp.id && !resp.transactionsHashes) {
      log(`Ордер без ID — вероятно не исполнен: ${JSON.stringify(resp).slice(0,120)}`, "WARN");
      return false;
    }
    cooldowns[market.id]  = Date.now();
    positions[market.id]  = { direction, tokenId, size, entrySide, entryPrice: price, time: Date.now(), negRisk: market.negRisk };
    savePositions();
    tradesCount++;
    currentBalance = await getBalance();
    log(`✅ СДЕЛКА [${direction}] $${betUsd.toFixed(2)} (10% портфеля) @ ${price}`, "TRADE");
    log(`   Рынок: ${market.question.slice(0, 70)}`, "TRADE");
    log(`   Новость: ${headline.slice(0, 80)}`, "TRADE");
    log(`   TP: +${CFG.TAKE_PROFIT*100}% | SL: -${CFG.STOP_LOSS*100}% | https://polymarket.com/event/${market.slug}`, "TRADE");
    return true;
  } catch (e) {
    log(`Ошибка ордера: ${e.message?.slice(0, 100)}`, "ERROR");
    return false;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  PROCESS NEWS
// ══════════════════════════════════════════════════════════════════════════════
async function processNewsItem(item, feedName, category) {
  const headline = (item.title || "").trim();
  const desc     = (item.contentSnippet || item.summary || "").slice(0, 300);
  const uid      = item.guid || item.link || headline;

  if (seenNews.has(uid)) return;
  seenNews.add(uid);
  if (seenNews.size > 5000) { // prevent memory leak
    const arr = [...seenNews];
    seenNews.clear();
    arr.slice(-2000).forEach(x => seenNews.add(x));
  }

  // Age filter
  if (item.pubDate) {
    const ageMin = (Date.now() - new Date(item.pubDate).getTime()) / 60000;
    if (ageMin > CFG.NEWS_MAX_AGE_MIN) return;
  }
  if (!headline || headline.length < 15) return;

  log(`[${category.toUpperCase()}] ${feedName}: ${headline.slice(0, 85)}`, "SIGNAL");
  signalsCount++;

  // Find matching markets
  const candidates = findBestMarkets(headline, desc, category);
  if (candidates.length === 0) return;

  // Position limit check
  if (Object.keys(positions).length >= CFG.MAX_OPEN_POSITIONS) {
    log(`Лимит позиций достигнут (${CFG.MAX_OPEN_POSITIONS})`);
    return;
  }

  for (const { market, score } of candidates) {
    if (cooldowns[market.id] && Date.now() - cooldowns[market.id] < CFG.COOLDOWN_MS) continue;
    if (positions[market.id]) continue;

    log(`МАТЧ ${(score * 100).toFixed(0)}%: "${market.question.slice(0, 60)}" (${market.hours.toFixed(0)}ч, vol=$${market.volume.toFixed(0)})`, "MATCH");

    // Direction analysis
    const analysis = await analyzeDirection(headline, market.question);
    log(`  → ${analysis.direction} | уверенность: ${(analysis.confidence * 100).toFixed(0)}% | ${analysis.reason}`, "MATCH");

    if (analysis.confidence < CFG.MIN_CONFIDENCE) {
      log(`  Уверенность ${(analysis.confidence*100).toFixed(0)}% < ${(CFG.MIN_CONFIDENCE*100).toFixed(0)}%, пропуск`);
      continue;
    }

    // Order book check
    const bk = await getBook(market.yesId);
    if (!bk) { log(`  Нет стакана, пропуск`); continue; }

    const price = bk.mid;
    if (analysis.direction === "YES" && (price > CFG.MAX_PRICE_YES || price < CFG.MIN_PRICE_YES)) {
      log(`  Цена ${price.toFixed(3)} вне диапазона, пропуск`); continue;
    }
    if (analysis.direction === "NO" && (price < (1 - CFG.MAX_PRICE_YES) || price > (1 - CFG.MIN_PRICE_YES))) {
      log(`  Цена ${price.toFixed(3)} вне диапазона для NO, пропуск`); continue;
    }
    if (bk.liq < CFG.MIN_LIQUIDITY) { log(`  Ликвидность $${bk.liq.toFixed(0)} < $${CFG.MIN_LIQUIDITY}, пропуск`); continue; }
    if (bk.spread > CFG.MAX_SPREAD)  { log(`  Спред ${bk.spread.toFixed(3)} слишком широкий, пропуск`); continue; }

    log(`  Стакан: YES=${price.toFixed(3)} спред=${bk.spread.toFixed(3)} ликв=$${bk.liq.toFixed(0)}`);
    await executeTrade(market, analysis.direction, bk, headline);
    break; // one trade per news item
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  RSS POLLING
// ══════════════════════════════════════════════════════════════════════════════
async function pollFeed(feed) {
  try {
    const parsed = await rssParser.parseURL(feed.url);
    for (const item of (parsed.items || []).slice(0, 20)) {
      await processNewsItem(item, feed.name, feed.cat);
    }
  } catch { /* skip broken feed */ }
}

async function pollAllFeeds() {
  const CHUNK = 6;
  for (let i = 0; i < FEEDS.length; i += CHUNK) {
    await Promise.allSettled(FEEDS.slice(i, i + CHUNK).map(f => pollFeed(f)));
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  MAIN
// ══════════════════════════════════════════════════════════════════════════════
async function main() {
  console.log(`
╔════════════════════════════════════════════════╗
║      Polymarket News Trading Bot v2.2          ║
╠════════════════════════════════════════════════╣
║  Адрес:  ${wallet.address.slice(0,20)}...     ║
║  Claude: ${anthropic ? "✅ API ключ" : "✅ CLI (OAuth)"}
║  Фидов:  ${String(FEEDS.length).padEnd(4)} источников новостей         ║
║  Ставка: 10% портфеля | TP +30% | SL -40%     ║
╚════════════════════════════════════════════════╝`);

  // Restore positions from disk
  loadPositions();

  // Balance
  try {
    currentBalance = await getBalance();
    const betUsd = currentBalance < CFG.LOW_BALANCE_USD ? CFG.LOW_BALANCE_BET : Math.max(CFG.MIN_BET_USD, currentBalance * CFG.BET_PCT);
    const betMode = currentBalance < CFG.LOW_BALANCE_USD ? "фикс" : "10%";
    log(`💰 USDC баланс: $${currentBalance.toFixed(2)} | ставка: $${betUsd.toFixed(2)} (${betMode})`);
    if (currentBalance < CFG.MIN_BET_USD) {
      log(`⚠️  Нужно минимум $${CFG.MIN_BET_USD} USDC на Polymarket → ${wallet.address}`, "WARN");
    }
  } catch (e) {
    log(`Баланс не получен: ${e.message?.slice(0, 60)}`, "WARN");
  }

  // Load markets
  await refreshMarkets();
  setInterval(() => refreshMarkets().catch(e => log(`refreshMarkets: ${e.message?.slice(0,60)}`, "WARN")), CFG.MARKET_REFRESH_MS);

  // Monitor open positions for TP/SL
  setInterval(() => checkPositions().catch(e => log(`checkPositions: ${e.message?.slice(0,60)}`, "WARN")), CFG.POSITION_CHECK_MS);

  // Stats every 10 min + cleanup
  setInterval(() => {
    const betUsd = currentBalance < CFG.LOW_BALANCE_USD ? CFG.LOW_BALANCE_BET : Math.max(CFG.MIN_BET_USD, currentBalance * CFG.BET_PCT);
    const betMode = currentBalance < CFG.LOW_BALANCE_USD ? "фикс" : "10%";
    log(`Баланс: $${currentBalance.toFixed(2)} | Ставка: $${betUsd.toFixed(2)} (${betMode}) | Сигналов: ${signalsCount} | Сделок: ${tradesCount} | Позиций: ${Object.keys(positions).length} | Рынков: ${marketCache.length}`, "STAT");

    // Purge expired cooldowns so the object doesn't grow forever
    const now = Date.now();
    for (const id of Object.keys(cooldowns)) {
      if (now - cooldowns[id] > CFG.COOLDOWN_MS) delete cooldowns[id];
    }
  }, 600_000);

  // Recreate rssParser every hour to release any accumulated internal state
  setInterval(() => { rssParser = new Parser({ timeout: 8000, headers: { "User-Agent": "Mozilla/5.0 (compatible; NewsBot/1.0)" } }); }, 3_600_000);

  // Poll news
  log(`Мониторинг запущен — ${FEEDS.length} источников, каждые ${CFG.POLL_INTERVAL_MS/1000} сек...`);
  await pollAllFeeds();
  setInterval(() => pollAllFeeds().catch(e => log(`pollAllFeeds: ${e.message?.slice(0,60)}`, "WARN")), CFG.POLL_INTERVAL_MS);
}

main().catch(e => { console.error("Fatal:", e.message); process.exit(1); });
