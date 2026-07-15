const axios = require("axios");

async function find() {
  const slug = "atp-cerundo-zandsch-2026-05-24";
  const r = await axios.get("https://gamma-api.polymarket.com/events", {
    params: { slug }
  }).catch(() => null);

  const r2 = await axios.get("https://gamma-api.polymarket.com/markets", {
    params: { slug }
  }).catch(() => null);

  for (const resp of [r, r2]) {
    if (!resp) continue;
    const data = resp.data;
    const arr = Array.isArray(data) ? data : [data];
    for (const item of arr) {
      if (!item || (!item.title && !item.question)) continue;
      console.log("Название:", item.title || item.question);
      console.log("endDate:", item.endDate || item.end_date);
      const markets = item.markets || [item];
      for (const m of markets) {
        const raw = m.clobTokenIds || m.tokens || "[]";
        const tokens = typeof raw === "string" ? JSON.parse(raw) : raw;
        console.log("Вопрос:", m.question);
        console.log("YES token:", tokens[0]);
        console.log("NO token:", tokens[1]);
        console.log("---");
      }
    }
  }
}
find().catch(e => console.error(e.message));
