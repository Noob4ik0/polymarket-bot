const axios = require("axios");

async function check() {
  const tokenId = "91829302820814313678664683389450359303551070901594910222433837441082230148429";
  const r = await axios.get("https://clob.polymarket.com/book", {
    params: { token_id: tokenId }
  });
  const bids = r.data.bids || [];
  const asks = r.data.asks || [];
  console.log("Все bids:", JSON.stringify(bids.slice(0,5)));
  console.log("Все asks:", JSON.stringify(asks.slice(0,5)));
}
check().catch(e => console.error(e.message));
