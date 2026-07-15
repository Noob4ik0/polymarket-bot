const axios = require("axios");
const now = Math.floor(Date.now()/1000);
const w = 300;
const slugs = [-1,0,1,2].map(i => "btc-updown-5m-" + (Math.round(now/w)*w + i*w));

Promise.all(slugs.map(slug =>
  axios.get("https://gamma-api.polymarket.com/markets", {params:{slug}}).catch(() => null)
)).then(results => {
  results.forEach(r => {
    const arr = Array.isArray(r?.data) ? r.data : [r?.data];
    arr.forEach(m => {
      if (!m || !m.question) return;
      const end = m.endDate || (m.events && m.events[0] && m.events[0].endDate);
      const min = end ? ((new Date(end)-Date.now())/1000/60).toFixed(1) : "?";
      const raw = m.clobTokenIds || m.tokens || "[]";
      const tokens = typeof raw === "string" ? JSON.parse(raw) : raw;
      console.log(min + "мин | " + m.question.slice(0,55));
      console.log("YES:", tokens[0]);
    });
  });
}).catch(e => console.error(e.message));
