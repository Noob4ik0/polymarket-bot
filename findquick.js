const axios = require("axios");

async function find() {
  const r = await axios.get("https://gamma-api.polymarket.com/markets", {
    params: { active: true, closed: false, limit: 200, order: "endDate", ascending: true }
  });
  const now = Date.now();
  const markets = (r.data || []).map(m => {
    const end = m.endDate || (m.events && m.events[0] && m.events[0].endDate);
    const hours = end ? ((new Date(end) - now) / 1000 / 3600) : 9999;
    return { hours, title: (m.question || m.title || "").slice(0, 65) };
  });
  markets.sort((a,b) => a.hours - b.hours);
  const positive = markets.filter(m => m.hours > 0);
  console.log("Ближайшие активные рынки:");
  positive.slice(0, 20).forEach(m => {
    console.log(`${m.hours.toFixed(1)}ч | ${m.title}`);
  });
}
find().catch(e => console.error(e.message));
