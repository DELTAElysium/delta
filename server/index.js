// DELTA: tokenized equities with a derivatives venue next door.
// Reads Hyperliquid's equity perps (oracle, mark, hourly funding) every 3 seconds, feeds the engine, serves the site and API.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createEngine, MARKETS, C, isWallet } = require('./engine');

const PORT = +(process.env.PORT || 8344);
const ROOT = path.join(__dirname, '..', 'client');
const DATA_PATH = process.env.DATA_PATH || path.join(__dirname, '..', 'data.json');
const DELTA_MINT = /^0x[a-fA-F0-9]{40}$/.test(process.env.DELTA_MINT || '') ? process.env.DELTA_MINT : '';
const X_URL = /^https:\/\/(x|twitter)\.com\/[A-Za-z0-9_]{1,15}$/.test(process.env.X_URL || '') ? process.env.X_URL : 'https://x.com/DELTAOnElysium';
const GH_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(process.env.GH_URL || '') ? process.env.GH_URL : 'https://github.com/DELTAElysium/delta';
const CHAIN = { name: 'Elysium', chainId: +(process.env.CHAIN_ID || 99901), rpc: process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', explorer: process.env.EXPLORER || 'https://elysium.kinetiq.xyz/explorer', currency: 'HYPE' };
const HL = process.env.HL_URL || 'https://api.hyperliquid.xyz/info', HL_DEX = process.env.HL_DEX || 'xyz';

let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')); } catch (e) {}
const eng = createEngine(db);
let saveT = null;
const save = () => { if (saveT) return; saveT = setTimeout(() => { saveT = null; fs.writeFile(DATA_PATH + '.tmp', JSON.stringify(db), (e) => { if (!e) fs.rename(DATA_PATH + '.tmp', DATA_PATH, () => {}); }); }, 2000); };

// ---- Hyperliquid feed ----
let LIVE = false, LAST_OK = 0; const APR7 = {};
const hl = async (body) => { const r = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error('hyperliquid ' + r.status); return r.json(); };
async function pull() {
  try {
    const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs', dex: HL_DEX }), rows = [];
    meta.universe.forEach((u, i) => { const sym = u.name.split(':').pop(), c = ctxs[i]; if (u.isDelisted || !MARKETS.includes(sym) || !c) return;
      rows.push({ sym, oracle: +c.oraclePx, mark: +c.markPx, funding: +c.funding, premium: +c.premium || 0, maxLev: u.maxLeverage, vol24: +c.dayNtlVlm, oi: +c.openInterest * +c.markPx, prev: +c.prevDayPx, apr7: APR7[sym] }); });
    if (rows.length) { eng.mark(rows); LIVE = true; LAST_OK = Date.now(); save(); }
  } catch (e) { LIVE = Date.now() - LAST_OK < 30e3; }
}
// seven-day average funding per market, from Hyperliquid's own funding history
async function pullHistory() {
  for (const sym of MARKETS) {
    try { const h = await hl({ type: 'fundingHistory', coin: HL_DEX + ':' + sym, startTime: Date.now() - 7 * 864e5 }); if (Array.isArray(h) && h.length) APR7[sym] = h.reduce((a, x) => a + +x.fundingRate, 0) / h.length * 8760; } catch (e) {}
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ---- http ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.txt': 'text/plain' };
const PAGES = { '/': 'index.html', '/hooks': 'hooks.html', '/vault': 'vault.html', '/rates': 'rates.html', '/positions': 'positions.html', '/leaderboard': 'leaderboard.html', '/docs': 'docs.html' };
function serve(req, res) {
  let u = decodeURIComponent(req.url.split('?')[0]).replace(/\/+$/, '') || '/';
  const f = path.normalize(path.join(ROOT, PAGES[u] || u));
  if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end('no'); }
  fs.readFile(f, (e, b) => {
    if (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    if (f.endsWith('common.js')) b = Buffer.from(b.toString().replace('{{X_URL}}', X_URL).replace('{{GH_URL}}', GH_URL));
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(b);
  });
}
const json = (res, o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
const body = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e4) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch (e) { r({}); } }); });

// the leaderboard walks every wallet, so each answer is kept for five seconds
const LB = new Map();
function leaderboard(q) { const w = isWallet(q.get('wallet')) ? q.get('wallet').toLowerCase() : '', hit = LB.get(w); if (hit && Date.now() - hit.t < 5000) return hit.d; if (LB.size > 500) LB.clear(); const d = eng.leaderboard(w); LB.set(w, { t: Date.now(), d }); return d; }
const GET = {
  '/api/leaderboard': (q) => leaderboard(q),
  '/api/config': () => ({ token: 'DELTA', mint: DELTA_MINT, x: X_URL, gh: GH_URL, chain: CHAIN, live: LIVE, lastPrice: LAST_OK, source: 'Hyperliquid · ' + HL_DEX, seed: C.SEED_USDC, params: C }),
  '/api/markets': () => eng.markets(),
  '/api/pools': () => eng.pools(),
  '/api/vault': () => eng.vaultView(),
  '/api/positions': () => ({ positions: eng.positions(), orders: eng.orders() }),
  '/api/stats': () => ({ ...eng.stats(), live: LIVE }),
  '/api/feed': () => eng.feed().slice(0, 40),
};
const POST = {
  '/api/swap': (d) => eng.swap(d.wallet, d.sym, d.side, d.amount),
  '/api/lp/add': (d) => eng.addLiquidity(d.wallet, d.sym, d.usdc),
  '/api/lp/remove': (d) => eng.removeLiquidity(d.wallet, d.sym, d.pct),
  '/api/vault/deposit': (d) => eng.vaultDeposit(d.wallet, d.usdc),
  '/api/vault/withdraw': (d) => eng.vaultWithdraw(d.wallet, d.pct),
  '/api/ftoken/buy': (d) => eng.fBuy(d.wallet, d.sym, d.usdc),
  '/api/ftoken/sell': (d) => eng.fSell(d.wallet, d.sym, d.pct),
  '/api/rateswap/open': (d) => eng.swapOpen(d.wallet, d.sym, d.side, d.notional, d.margin),
  '/api/rateswap/close': (d) => eng.swapClose(d.wallet, d.id),
  '/api/option/buy': (d) => eng.optBuy(d.wallet, d.sym, d.kind, d.notional, d.strike),
  '/api/option/close': (d) => eng.optClose(d.wallet, d.id),
  '/api/pos/open': (d) => eng.posOpen(d.wallet, d.sym, d.side, d.sizeUsd, d.lev),
  '/api/pos/redeem': (d) => eng.posRedeem(d.wallet, d.id, d.pct),
  '/api/pos/transfer': (d) => eng.posTransfer(d.wallet, d.id, d.to, d.shares),
  '/api/pos/list': (d) => eng.posList(d.wallet, d.id, d.shares, d.px),
  '/api/pos/cancel': (d) => eng.posCancel(d.wallet, d.id),
  '/api/pos/buy': (d) => eng.posBuy(d.wallet, d.id),
};
const server = http.createServer(async (req, res) => {
  const u = req.url.split('?')[0];
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' }); return res.end(); }
    if (req.method === 'GET' && GET[u]) return json(res, GET[u](new URL(req.url, 'http://x').searchParams));
    if (req.method === 'POST' && (u === '/api/account' || POST[u])) {
      const d = await body(req);
      if (!isWallet(d.wallet)) return json(res, { error: 'connect a wallet first' });
      if (!LAST_OK) return json(res, { error: 'waiting for the first Hyperliquid price' });
      if (u === '/api/account') return json(res, eng.account(d.wallet));
      const r = POST[u](d); if (r.error) return json(res, r);
      save(); return json(res, { ...r, account: eng.account(d.wallet) });
    }
  } catch (e) { return json(res, { error: 'server error' }, 500); }
  serve(req, res);
});

(async () => {
  await pull();
  server.listen(PORT, () => console.log(`DELTA on :${PORT} · ${Object.keys(db.mkt).length} equity markets from Hyperliquid (${HL_DEX}) · live=${LIVE}`));
  setInterval(pull, 3000);
  pullHistory(); setInterval(pullHistory, 3600e3);
})();
