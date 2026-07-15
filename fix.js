const fs = require('fs');
let code = fs.readFileSync('bot.js', 'utf8');
code = code.replace(
  'const spreadPct = (bestAsk - bestBid);',
  'const spreadPct = bestAsk - bestBid;'
);
code = code.replace(
  "const spreadOk = spreadPct <= 0.15;",
  "const spreadOk = spreadPct <= 0.20;"
);
fs.writeFileSync('bot.js', code);
console.log('done');
