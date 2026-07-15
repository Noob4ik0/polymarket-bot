const axios = require("axios");

async function find() {
  const r = await axios.get("https://gamma-api.polymarket.com/markets", {
    params: { 
      active: true, 
      closed: false, 
      limit: 200,
      order: "endDate",
      ascending: "true"
    }
  });

  const now = Date.now();
  const all = r.data || [];
  console.log("Всего рынков:", all.length);
  
  all.forEach(m => {
    const end = m.endDate || (m.events && m.events[0] && m.events[0].endDate);
    if (!end) return;
    const hours = ((new Date(end) - now) / 1000 / 3600);
    if (hours > 0 && hours < 200) {
      console.log(`${hours.toFixed(1)}ч | ${(m.question||"").slice(0,65)}`);
    }
  });
}
find().catch(e => console.error(e.message));
