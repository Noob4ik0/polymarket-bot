require("dotenv").config();
const axios = require("axios");

async function check() {
  // Пробуем разные эндпоинты
  const endpoints = [
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=200&tag=crypto",
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=200&tag=prices",
    "https://gamma-api.polymarket.com/events?active=true&closed=false&limit=200",
  ];

  for (const url of endpoints) {
    try {
      const r = await axios.get(url, { timeout: 10000 });
      const data = r.data?.markets || r.data || [];
      const now = Date.now();
      const quick = data.filter(m => {
        const endDate = m.endDate || m.end_date || m.events?.[0]?.endDate;
        if (!endDate) return false;
        const diffH = (new Date(endDate) - now) / 1000 / 3600;
        return diffH >= 0 && diffH <= 24;
      });
      console.log(`\n[${url.split("?")[1]}] Всего: ${data.length} | До 24ч: ${quick.length}`);
      quick.slice(0,5).forEach(m => {
        const endDate = m.endDate || m.end_date || m.events?.[0]?.endDate;
        const diffMin = ((new Date(endDate) - now) / 1000 / 60).toFixed(0);
        console.log(`  ${diffMin}мин | ${(m.question||m.title||"").slice(0,65)}`);
      });
    } catch(e) {
      console.log(`Ошибка: ${e.message}`);
    }
  }
}
check().catch(e => console.error(e.message));
