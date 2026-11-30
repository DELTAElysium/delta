// DELTA engine: four products on one ledger, all marked to Hyperliquid's stock, commodity, index and currency perps.
//   1. hooks      strategy hook on stock/USDC pools: funding-aware fee before a swap, perp hedge after it
//   2. vault      the basis trade: long the stock, short the perp, collect funding
//   3. rates      funding as an asset: fTokens (compounding funding index) and fixed-for-floating rate swaps
//   4. positions  a perp position minted as a fungible token: transfer it, sell it, redeem it
// Pure state machine. No I/O here: index.js feeds it prices and persists `db`.
'use strict';

// Every market DELTA lists: [Hyperliquid symbol, kind, display name]. Order here is the order everywhere.
const LIST = [
  ['TSLA', 'stock', 'Tesla'], ['NVDA', 'stock', 'Nvidia'], ['AAPL', 'stock', 'Apple'], ['MSFT', 'stock', 'Microsoft'], ['GOOGL', 'stock', 'Alphabet'], ['AMZN', 'stock', 'Amazon'], ['META', 'stock', 'Meta'],
  ['HOOD', 'stock', 'Robinhood'], ['COIN', 'stock', 'Coinbase'], ['PLTR', 'stock', 'Palantir'], ['AMD', 'stock', 'AMD'], ['MU', 'stock', 'Micron'], ['INTC', 'stock', 'Intel'], ['MSTR', 'stock', 'Strategy'],
  ['CRCL', 'stock', 'Circle'], ['NFLX', 'stock', 'Netflix'], ['ORCL', 'stock', 'Oracle'], ['TSM', 'stock', 'TSMC'], ['BABA', 'stock', 'Alibaba'], ['COST', 'stock', 'Costco'], ['LLY', 'stock', 'Eli Lilly'],
  ['RIVN', 'stock', 'Rivian'], ['CRWV', 'stock', 'CoreWeave'], ['SNDK', 'stock', 'Sandisk'], ['AVGO', 'stock', 'Broadcom'], ['GME', 'stock', 'GameStop'], ['RKLB', 'stock', 'Rocket Lab'],
  ['GOLD', 'commodity', 'Gold'], ['SILVER', 'commodity', 'Silver'], ['CL', 'commodity', 'WTI crude oil'], ['BRENTOIL', 'commodity', 'Brent crude oil'], ['COPPER', 'commodity', 'Copper'], ['NATGAS', 'commodity', 'Natural gas'], ['PLATINUM', 'commodity', 'Platinum'],
  ['SP500', 'index', 'US 500'], ['XYZ100', 'index', 'US tech 100'], ['JP225', 'index', 'Japan 225'],
  ['EUR', 'fx', 'Euro / US dollar'], ['JPY', 'fx', 'US dollar / yen'], ['GBP', 'fx', 'Pound / US dollar'],
];
const MARKETS = LIST.map((x) => x[0]), INFO = Object.fromEntries(LIST.map(([s, kind, name]) => [s, { kind, name }]));
const rank = (s) => { const i = MARKETS.indexOf(s); return i < 0 ? 1e9 : i; }, info = (s) => INFO[s] || { kind: 'stock', name: s };
const C = {
  SEED_USDC: 10000,          // ledger balance every new wallet starts with
  POOL_SEED: 200000,         // protocol-owned liquidity per pool (USDC value)
  VAULT_SEED: 100000,        // protocol-owned vault shares
  BASE_FEE: 0.0005,          // hook base swap fee (5 bps)
  MAX_FEE: 0.01,             // hook fee ceiling (100 bps)
  PROTOCOL_CUT: 0.1,         // share of swap fees kept by the protocol
  SPOT_FEE: 0.0005,          // cost of trading the stock leg
  PERP_FEE: 0.00045,         // Hyperliquid taker fee on every hedge order
  VAULT_DEPLOY: 0.9,         // share of vault NAV put to work, the rest is margin buffer
  VAULT_TOP: 5, VAULT_CAP: 0.35, VAULT_REBALANCE_MS: 3600e3,
  FTOKEN_FEE: 0.0005,
  SWAP_TENOR_DAYS: 30, SWAP_SPREAD: 0.0025, SWAP_FEE: 0.0002, SWAP_MIN_MARGIN: 0.05, SWAP_LIQ: 0.25,
  OPT_TENOR_DAYS: 7, OPT_SPREAD: 0.1, OPT_MIN_VOL: 0.25,
  POS_FEE: 0.0006, POS_LIQ_FEE: 0.005, ORDER_FEE: 0.003,
  MAX_DT: 300,               // seconds of accrual applied per mark at most
};
const YEAR_MS = 365 * 864e5, YEAR_S = 365 * 86400, HOURS = 8760;
const PROTOCOL = 'protocol';
const isWallet = (s) => typeof s === 'string' && /^0x[a-fA-F0-9]{40}$/.test(s);
const lc = (s) => String(s).toLowerCase();
const clamp = (lo, hi, v) => Math.max(lo, Math.min(hi, v));
const pos = (v) => { const n = +v; return isFinite(n) && n > 0 ? n : 0; };
const err = (m) => ({ error: m });

function createEngine(db, opt = {}) {
  const clock = opt.now || Date.now;
  db.wallets = db.wallets || {}; db.mkt = db.mkt || {}; db.pools = db.pools || {};
  db.vault = db.vault || { shares: 0, holders: {}, cash: 0, legs: {}, nav: [], lastReb: 0, stat: { funding: 0, basis: 0, costs: 0 } };
  db.fsupply = db.fsupply || {}; db.swaps = db.swaps || []; db.opts = db.opts || []; db.pos = db.pos || []; db.orders = db.orders || [];
  db.feed = db.feed || []; db.fees = db.fees || 0; db.house = db.house || 0; db.volume = db.volume || 0; db.seq = db.seq || 0;
  db.genesis = db.genesis || clock();

  const id = (p) => p + (++db.seq).toString(36).padStart(4, '0');
  const W = (a) => { a = lc(a); return db.wallets[a] || (db.wallets[a] = { usdc: C.SEED_USDC, stock: {}, f: {}, since: clock() }); };
  const M = (s) => db.mkt[s];
  const say = (kind, sym, text, usd) => { db.feed.unshift({ t: clock(), kind, sym, text, usd: usd || 0 }); if (db.feed.length > 80) db.feed.length = 80; };
  const add = (o, k, v) => { o[k] = (o[k] || 0) + v; if (Math.abs(o[k]) < 1e-12) delete o[k]; };

  // ---------------------------------------------------------------- markets
  // One row per stock from Hyperliquid: oracle (spot), mark (perp), hourly funding. Funding accrues between marks
  // at the previous rate; perp legs held by pools and the vault are marked to market in the same step.
  function mark(rows) {
    const now = clock();
    for (const r of rows) {
      if (!(r.oracle > 0) || !(r.mark > 0)) continue;
      let m = M(r.sym);
      if (!m) { m = db.mkt[r.sym] = { sym: r.sym, oracle: r.oracle, mark: r.mark, funding: r.funding || 0, cumRate: 0, cumFU: 0, fIdx: 1, rates: [], ts: now, lastSample: 0 }; }
      const dt = clamp(0, C.MAX_DT, (now - m.ts) / 1000), dRate = m.funding * dt / 3600, dFU = m.mark * dRate, dMark = r.mark - m.mark, dOracle = r.oracle - m.oracle;
      m.cumRate += dRate; m.cumFU += dFU; m.fIdx *= 1 + dRate; m.acc = (m.acc || 0) + dt;
      const p = db.pools[r.sym];
      if (p && p.hq) { const pnl = p.hq * dMark, fund = -p.hq * dFU; p.hedgeCash += pnl + fund; p.stat.hedgePnl += pnl; p.stat.funding += fund; }
      const leg = db.vault.legs[r.sym];
      if (leg && leg.q) { const fund = leg.q * dFU; db.vault.cash += -leg.q * dMark + fund; db.vault.stat.funding += fund; db.vault.stat.basis += leg.q * (dOracle - dMark); }
      Object.assign(m, { oracle: r.oracle, mark: r.mark, funding: r.funding || 0, premium: r.premium || 0, maxLev: r.maxLev || 10, vol24: r.vol24 || 0, oi: r.oi || 0, prev: r.prev || r.oracle, ts: now });
      if (r.apr7 != null) m.apr7 = r.apr7;
      if (now - m.lastSample >= 60e3) { m.rates.push([now, m.funding]); if (m.rates.length > 1440) m.rates.shift(); m.lastSample = now; }
      if (!db.pools[r.sym]) seedPool(m);
    }
    tick();
  }
  const basis = (m) => (m.mark - m.oracle) / m.oracle;
  // one-hour time-weighted funding, as an annual rate
  function twap(m) { const s = m.rates.slice(-60); if (!s.length) return m.funding * HOURS; return s.reduce((a, x) => a + x[1], 0) / s.length * HOURS; }

  // ---------------------------------------------------------------- 1. hook pools
  function seedPool(m) {
    const half = C.POOL_SEED / 2;
    const p = db.pools[m.sym] = { sym: m.sym, x: half / m.oracle, y: half, shares: C.POOL_SEED, lp: { [PROTOCOL]: C.POOL_SEED }, hq: 0, hedgeCash: 0,
      stat: { vol: 0, fees: 0, funding: 0, hedgePnl: 0, hedgeCost: 0, swaps: 0, since: clock() }, day: [] };
    afterSwap(p, m); p.hedgeCash = 0; p.stat.hedgeCost = 0;   // the opening hedge is paid by the protocol, so a share starts at exactly 1.00
  }
  // beforeSwap: the fee widens with the perp's dislocation from spot, because that is what the hedge will cost
  const hookFee = (m) => clamp(C.BASE_FEE, C.MAX_FEE, C.BASE_FEE + Math.abs(basis(m)));
  // afterSwap / afterAddLiquidity / afterRemoveLiquidity: short exactly the stock the pool now holds
  function afterSwap(p, m) {
    const d = -p.x - p.hq; if (Math.abs(d) * m.mark < 1) return 0;
    const cost = Math.abs(d) * m.mark * C.PERP_FEE; p.hedgeCash -= cost; p.stat.hedgeCost += cost; p.hq = -p.x; return d;
  }
  const poolNav = (p, m) => p.x * m.oracle + p.y + p.hedgeCash;
  function bookVol(p, usd, fee) { const now = clock(); p.stat.vol += usd; p.stat.fees += fee; p.stat.swaps++; db.volume += usd; p.day.push([now, usd, fee]); while (p.day.length && now - p.day[0][0] > 864e5) p.day.shift(); }

  function swap(wallet, sym, side, amount) {
    const m = M(sym), p = db.pools[sym]; if (!m || !p) return err('no pool for that stock');
    const w = W(wallet), a = pos(amount), f = hookFee(m); if (!a) return err('enter an amount');
    let out, usd, feeUsd;
    if (side === 'buy') {
      if (w.usdc < a) return err('not enough USDC');
      const net = a * (1 - f); out = p.x * net / (p.y + net); if (out > p.x * 0.3) return err('too large for this pool');
      feeUsd = a * f; p.y += a - feeUsd * C.PROTOCOL_CUT; p.x -= out; w.usdc -= a; add(w.stock, sym, out); usd = a;
    } else {
      if ((w.stock[sym] || 0) < a - 1e-9) return err('not enough ' + sym);
      const net = a * (1 - f); out = p.y * net / (p.x + net); if (out > p.y * 0.3) return err('too large for this pool');
      feeUsd = a * f * m.oracle; p.x += a; p.y -= out + feeUsd * C.PROTOCOL_CUT; add(w.stock, sym, -a); w.usdc += out; usd = out;
    }
    db.fees += feeUsd * C.PROTOCOL_CUT; bookVol(p, usd, feeUsd * (1 - C.PROTOCOL_CUT));
    const d = afterSwap(p, m);
    say('swap', sym, `${side} ${sym} · fee ${(f * 1e4).toFixed(1)} bps · hedge ${d >= 0 ? '+' : ''}${d.toFixed(3)} perp`, usd);
    return { ok: true, out, fee: f, feeUsd, hedge: d, price: p.y / p.x };
  }
  // Arbitrage keeps each pool at the oracle price: outside the fee band, the keeper trades it back to the band edge
  // and pays the hook fee. That fee is the LPs' income; the hedge removes the stock exposure it leaves behind.
  function arb(p, m) {
    const f = hookFee(m), k = p.x * p.y, px = p.y / p.x, O = m.oracle; let usd = 0, feeUsd = 0;
    if (px < O * (1 - f)) { const t = O * (1 - f), nx = Math.sqrt(k / t), ny = Math.sqrt(k * t); usd = ny - p.y; feeUsd = usd * f / (1 - f); p.x = nx; p.y = ny + feeUsd * (1 - C.PROTOCOL_CUT); }
    else if (px > O * (1 + f)) { const t = O * (1 + f), nx = Math.sqrt(k / t), ny = Math.sqrt(k * t), fs = (nx - p.x) * f / (1 - f); usd = p.y - ny; feeUsd = fs * O; p.x = nx + fs; p.y = ny - feeUsd * C.PROTOCOL_CUT; }
    else return 0;
    db.fees += feeUsd * C.PROTOCOL_CUT; bookVol(p, usd, feeUsd * (1 - C.PROTOCOL_CUT)); afterSwap(p, m); return usd;
  }
  function addLiquidity(wallet, sym, usdc) {
    const m = M(sym), p = db.pools[sym]; if (!m || !p) return err('no pool for that stock');
    const w = W(wallet), a = pos(usdc); if (!a) return err('enter an amount'); if (w.usdc < a) return err('not enough USDC');
    const nps = poolNav(p, m) / p.shares, s = a / (p.x * m.oracle + p.y), sh = a / nps;
    p.x *= 1 + s; p.y *= 1 + s; p.shares += sh; add(p.lp, lc(wallet), sh); w.usdc -= a; afterSwap(p, m);
    say('lp', sym, `add liquidity ${sym}/USDC · hedge resized`, a); return { ok: true, shares: sh };
  }
  function removeLiquidity(wallet, sym, pct) {
    const m = M(sym), p = db.pools[sym]; if (!m || !p) return err('no pool for that stock');
    const have = p.lp[lc(wallet)] || 0, sh = have * clamp(0, 1, pos(pct) / 100); if (!(sh > 0)) return err('no liquidity to remove');
    const phi = sh / p.shares, stockUsd = phi * p.x * m.oracle, pay = Math.max(0, phi * poolNav(p, m) - stockUsd * C.SPOT_FEE);
    p.x *= 1 - phi; p.y *= 1 - phi; p.hedgeCash *= 1 - phi; p.shares -= sh; add(p.lp, lc(wallet), -sh); W(wallet).usdc += pay; afterSwap(p, m);
    say('lp', sym, `remove liquidity ${sym}/USDC · hedge resized`, pay); return { ok: true, usdc: pay };
  }
  function poolView(p) {
    const m = M(p.sym), nav = poolNav(p, m), day = p.day.reduce((a, d) => [a[0] + d[1], a[1] + d[2]], [0, 0]), hedgeUsd = -p.hq * m.mark;
    return { sym: p.sym, kind: info(p.sym).kind, name: info(p.sym).name, price: p.y / p.x, oracle: m.oracle, mark: m.mark, basisBps: basis(m) * 1e4, fee: hookFee(m), stock: p.x, usdc: p.y, tvl: nav, nps: nav / p.shares, shares: p.shares,
      hedge: p.hq, hedgeUsd, hedgeCash: p.hedgeCash, vol24: day[0], fees24: day[1], volume: p.stat.vol, fees: p.stat.fees, swaps: p.stat.swaps,
      fundingEarned: p.stat.funding, hedgeCost: p.stat.hedgeCost, feeApr: nav > 0 ? day[1] * 365 / nav : 0, fundingApr: nav > 0 ? m.funding * HOURS * hedgeUsd / nav : 0, protocolOwned: (p.lp[PROTOCOL] || 0) / p.shares };
  }

  // ---------------------------------------------------------------- 2. basis vault
  const V = db.vault;
  const vaultNav = () => V.cash + Object.entries(V.legs).reduce((a, [s, l]) => a + l.q * M(s).oracle, 0);
  const vaultNps = () => (V.shares > 0 ? vaultNav() / V.shares : 1);
  // Top funding payers, weighted by rate, capped per name. Negative-funding names are never held.
  function vaultTargets() {
    const c = Object.values(db.mkt).map((m) => ({ sym: m.sym, r: twap(m) })).filter((x) => x.r > 0).sort((a, b) => b.r - a.r).slice(0, C.VAULT_TOP);
    const sum = c.reduce((a, x) => a + x.r, 0), t = {}; for (const x of c) t[x.sym] = Math.min(C.VAULT_CAP, x.r / sum) * C.VAULT_DEPLOY; return t;
  }
  function vaultTrade(sym, dq) { const m = M(sym), cost = Math.abs(dq) * m.oracle * (C.SPOT_FEE + C.PERP_FEE); const l = V.legs[sym] || (V.legs[sym] = { q: 0 }); l.q += dq; V.cash -= dq * m.oracle + cost; V.stat.costs += cost; if (l.q < 1e-9) delete V.legs[sym]; return cost; }
  function vaultRebalance(force) {
    const nav = vaultNav(); if (!(nav > 0)) return; const t = vaultTargets(); let n = 0;
    for (const sym of new Set([...Object.keys(V.legs), ...Object.keys(t)])) {
      const m = M(sym), want = (t[sym] || 0) * nav / m.oracle, dq = want - ((V.legs[sym] || {}).q || 0);
      if (!force && Math.abs(dq) * m.oracle < nav * 0.01) continue; vaultTrade(sym, dq); n++;
    }
    V.lastReb = clock(); if (n) say('vault', '', `vault rebalanced ${n} leg${n === 1 ? '' : 's'} to the top funding payers`, nav);
  }
  function vaultDeposit(wallet, usdc) {
    const w = W(wallet), a = pos(usdc); if (!a) return err('enter an amount'); if (w.usdc < a) return err('not enough USDC');
    const navB = vaultNav(), nps = vaultNps(); w.usdc -= a; V.cash += a; let cost = 0;
    if (Object.keys(V.legs).length && navB > 0) for (const [s, l] of Object.entries(V.legs)) cost += vaultTrade(s, l.q * a / navB);
    const sh = (a - cost) / nps; V.shares += sh; add(V.holders, lc(wallet), sh);
    if (!Object.keys(V.legs).length) vaultRebalance(true);
    say('vault', '', 'vault deposit · legs scaled up', a); return { ok: true, shares: sh, nps: vaultNps() };
  }
  function vaultWithdraw(wallet, pct) {
    const have = V.holders[lc(wallet)] || 0, sh = have * clamp(0, 1, pos(pct) / 100); if (!(sh > 0)) return err('no vault shares');
    const phi = sh / V.shares, navB = vaultNav(); let cost = 0; for (const [s, l] of Object.entries(V.legs)) cost += vaultTrade(s, -l.q * phi);
    const pay = Math.max(0, phi * navB - cost); V.cash -= pay; V.shares -= sh; add(V.holders, lc(wallet), -sh); W(wallet).usdc += pay;
    say('vault', '', 'vault withdrawal · legs scaled down', pay); return { ok: true, usdc: pay };
  }
  function vaultView() {
    const nav = vaultNav(), nps = vaultNps(), el = (clock() - (V.since || db.genesis)) / YEAR_MS;
    const legs = Object.entries(V.legs).map(([s, l]) => { const m = M(s); return { sym: s, q: l.q, spotUsd: l.q * m.oracle, perpUsd: -l.q * m.mark, weight: nav > 0 ? l.q * m.oracle / nav : 0, fundingApr: m.funding * HOURS, twapApr: twap(m), basisBps: basis(m) * 1e4 }; }).sort((a, b) => b.weight - a.weight);
    return { nav, nps, shares: V.shares, cash: V.cash, legs, apr: legs.reduce((a, l) => a + l.weight * l.fundingApr, 0), realizedApr: el > 0 ? (nps - 1) / el : 0, funding: V.stat.funding, basis: V.stat.basis, costs: V.stat.costs,
      lastRebalance: V.lastReb, nextRebalance: V.lastReb + C.VAULT_REBALANCE_MS, history: V.nav.slice(-720), protocolOwned: V.shares > 0 ? (V.holders[PROTOCOL] || 0) / V.shares : 0, holders: Object.keys(V.holders).length };
  }

  // ---------------------------------------------------------------- 3. funding as an asset
  // fTOKEN: one unit is worth the market's funding index. It starts at 1.00 and compounds at whatever the perp pays.
  function fBuy(wallet, sym, usdc) {
    const m = M(sym); if (!m) return err('no such market'); const w = W(wallet), a = pos(usdc); if (!a) return err('enter an amount'); if (w.usdc < a) return err('not enough USDC');
    const fee = a * C.FTOKEN_FEE, q = (a - fee) / m.fIdx; w.usdc -= a; add(w.f, sym, q); add(db.fsupply, sym, q); db.fees += fee; db.volume += a;
    say('rate', sym, `mint f${sym} at ${m.fIdx.toFixed(6)}`, a); return { ok: true, qty: q, price: m.fIdx };
  }
  function fSell(wallet, sym, pct) {
    const m = M(sym); if (!m) return err('no such market'); const w = W(wallet), q = (w.f[sym] || 0) * clamp(0, 1, pos(pct) / 100); if (!(q > 0)) return err('no f' + sym + ' to redeem');
    const gross = q * m.fIdx, fee = gross * C.FTOKEN_FEE; add(w.f, sym, -q); add(db.fsupply, sym, -q); w.usdc += gross - fee; db.fees += fee; db.volume += gross;
    say('rate', sym, `redeem f${sym} at ${m.fIdx.toFixed(6)}`, gross); return { ok: true, usdc: gross - fee };
  }
  // Rate swap: pay a fixed annual rate and receive the floating funding (or the reverse) on a notional, for 30 days.
  const swapQuote = (m, side) => twap(m) + (side === 'pay' ? C.SWAP_SPREAD : -C.SWAP_SPREAD);
  function swapValue(s) {
    const m = M(s.sym), tenor = C.SWAP_TENOR_DAYS / 365, el = Math.min(tenor, (clock() - s.ts) / YEAR_MS), acc = s.acc == null ? el : Math.min(tenor, ((m.acc || 0) - s.acc) / YEAR_S), sign = s.side === 'pay' ? 1 : -1;
    const carry = sign * s.notional * ((m.cumRate - s.snap) - s.fixed * acc), mtm = sign * s.notional * (twap(m) - s.fixed) * (tenor - el);
    return { carry, mtm, pnl: carry + mtm, equity: s.margin + carry + mtm, elapsed: el, tenor, expired: el >= tenor };
  }
  function swapOpen(wallet, sym, side, notional, margin) {
    const m = M(sym); if (!m) return err('no such market'); side = side === 'receive' ? 'receive' : 'pay';
    const w = W(wallet), n = pos(notional); if (!n) return err('enter a notional'); const mg = Math.max(pos(margin), n * C.SWAP_MIN_MARGIN), fee = n * C.SWAP_FEE;
    if (w.usdc < mg + fee) return err(`needs ${(mg + fee).toFixed(2)} USDC of margin and fee`);
    w.usdc -= mg + fee; db.fees += fee; db.volume += n;
    const s = { id: id('s'), wallet: lc(wallet), sym, side, notional: n, fixed: swapQuote(m, side), margin: mg, snap: m.cumRate, acc: m.acc || 0, ts: clock() }; db.swaps.push(s);
    say('rate', sym, `${side} fixed ${(s.fixed * 100).toFixed(2)}% on ${sym} funding`, n); return { ok: true, swap: s };
  }
  function swapSettle(s, why) {
    const v = swapValue(s), pay = Math.max(0, v.equity), i = db.swaps.indexOf(s); if (i >= 0) db.swaps.splice(i, 1);
    W(s.wallet).usdc += pay; db.house -= pay - s.margin; say('rate', s.sym, `${why} swap on ${s.sym} funding`, s.notional); return { ok: true, usdc: pay, pnl: pay - s.margin };
  }
  function swapClose(wallet, sid) { const s = db.swaps.find((x) => x.id === sid && x.wallet === lc(wallet)); return s ? swapSettle(s, 'closed') : err('no such swap'); }

  // Rate options. A cap pays when funding, averaged over the 7-day term, runs above the strike. A floor pays when it runs below.
  // payoff = notional x max(0, +/-(funding accrued - strike x time)). The buyer pays a premium up front and can lose no more than that.
  const N01 = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  const CDF = (x) => { const t = 1 / (1 + 0.2316419 * Math.abs(x)), p = 1 - N01(x) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return x >= 0 ? p : 1 - p; };
  // how far the 7-day average rate is expected to land from today's: the spread of the last day's funding, damped by the averaging window
  function optVol(m) { const s = m.rates.slice(-1440).map((x) => x[1] * HOURS); if (s.length < 30) return C.OPT_MIN_VOL; const mean = s.reduce((a, x) => a + x, 0) / s.length, sd = Math.sqrt(s.reduce((a, x) => a + (x - mean) ** 2, 0) / s.length); return Math.max(C.OPT_MIN_VOL, sd / Math.sqrt(C.OPT_TENOR_DAYS)); }
  // normal (Bachelier) model on the average rate, plus the protocol's spread
  function optQuote(m, kind, strike, notional) { const T = C.OPT_TENOR_DAYS / 365, F = twap(m), sd = optVol(m), d = (F - strike) / sd, call = (F - strike) * CDF(d) + sd * N01(d), v = kind === 'floor' ? call - (F - strike) : call; return Math.max(0, v) * notional * T * (1 + C.OPT_SPREAD); }
  function optValue(o) { const m = M(o.sym), T = C.OPT_TENOR_DAYS / 365, el = Math.min(T, (clock() - o.ts) / YEAR_MS), acc = Math.min(T, ((m.acc || 0) - o.acc) / YEAR_S), diff = (m.cumRate - o.snap) - o.strike * acc;
    return { value: o.notional * Math.max(0, o.kind === 'cap' ? diff : -diff), elapsed: el, tenor: T, expired: el >= T, avg: acc > 0 ? (m.cumRate - o.snap) / acc : twap(m) }; }
  function optBuy(wallet, sym, kind, notional, strikePct) {
    const m = M(sym); if (!m) return err('no such market'); kind = kind === 'floor' ? 'floor' : 'cap'; const w = W(wallet), n = pos(notional), k = +strikePct / 100;
    if (!n) return err('enter a notional'); if (!isFinite(k) || Math.abs(k) > 10) return err('strike must be between -1000% and 1000%');
    const prem = optQuote(m, kind, k, n); if (prem < 0.01) return err('that strike is too far away to price'); if (w.usdc < prem) return err(`the premium is ${prem.toFixed(2)} USDC`);
    w.usdc -= prem; db.house += prem; db.fees += prem * C.OPT_SPREAD / (1 + C.OPT_SPREAD); db.volume += n;
    const o = { id: id('c'), wallet: lc(wallet), sym, kind, notional: n, strike: k, premium: prem, snap: m.cumRate, acc: m.acc || 0, ts: clock() }; db.opts.push(o);
    say('rate', sym, `bought a ${kind} at ${(k * 100).toFixed(1)}% on ${sym} funding`, n); return { ok: true, option: o };
  }
  function optSettle(o, why) { const v = optValue(o), i = db.opts.indexOf(o); if (i >= 0) db.opts.splice(i, 1); W(o.wallet).usdc += v.value; db.house -= v.value; say('rate', o.sym, `${why} ${o.kind} on ${o.sym} funding`, o.notional); return { ok: true, usdc: v.value, pnl: v.value - o.premium }; }
  function optClose(wallet, oid) { const o = db.opts.find((x) => x.id === oid && x.wallet === lc(wallet)); if (!o) return err('no such option'); return optValue(o).value > 0 ? optSettle(o, 'exercised') : err('nothing has built up to exercise yet; it settles by itself on day 7'); }

  // ---------------------------------------------------------------- 4. tokenized perp positions
  // A position is minted with one share per USDC of margin. Shares are fungible within a position.
  function posValue(p) {
    const m = M(p.sym), pnl = p.q * (m.mark - p.entry), fund = -p.q * (m.cumFU - p.fSnap), notional = Math.abs(p.q) * m.mark, equity = p.margin + pnl + fund;
    return { pnl, funding: fund, notional, equity, price: equity / p.shares, maint: notional / (2 * (m.maxLev || 10)), lev: equity > 0 ? notional / equity : 0 };
  }
  function posOpen(wallet, sym, side, sizeUsd, lev) {
    const m = M(sym); if (!m) return err('no such market'); const w = W(wallet), size = pos(sizeUsd); if (!size) return err('enter a size');
    lev = clamp(1, m.maxLev || 10, +lev || 1); const margin = size / lev, fee = size * C.POS_FEE; if (margin < 1) return err('margin under 1 USDC'); if (w.usdc < margin + fee) return err('not enough USDC for margin and fee');
    w.usdc -= margin + fee; db.fees += fee; db.volume += size; side = side === 'short' ? 'short' : 'long';
    const pid = id('p'), p = { id: pid, ticker: `p${sym}-${lev % 1 ? lev.toFixed(1) : lev}${side === 'long' ? 'L' : 'S'}-${pid.slice(-3)}`, sym, side, lev0: lev, q: (side === 'long' ? 1 : -1) * size / m.mark, entry: m.mark, margin, fSnap: m.cumFU, shares: margin, holders: { [lc(wallet)]: margin }, minter: lc(wallet), ts: clock() };
    db.pos.push(p); say('pos', sym, `minted ${p.ticker}`, size); return { ok: true, position: p };
  }
  function posGet(pid) { return db.pos.find((p) => p.id === pid); }
  function posRedeem(wallet, pid, pct) {
    const p = posGet(pid); if (!p) return err('no such position'); const have = p.holders[lc(wallet)] || 0, sh = have * clamp(0, 1, pos(pct) / 100); if (!(sh > 0)) return err('you hold no shares of it');
    const v = posValue(p), phi = sh / p.shares, fee = phi * v.notional * C.POS_FEE, pay = Math.max(0, phi * v.equity - fee);
    p.q *= 1 - phi; p.margin *= 1 - phi; p.shares -= sh; add(p.holders, lc(wallet), -sh); W(wallet).usdc += pay; db.fees += fee; db.volume += phi * v.notional;
    if (p.shares < 1e-9 && !db.orders.some((o) => o.pos === pid)) db.pos.splice(db.pos.indexOf(p), 1);
    say('pos', p.sym, `redeemed ${(phi * 100).toFixed(0)}% of ${p.ticker}`, pay); return { ok: true, usdc: pay };
  }
  function posTransfer(wallet, pid, to, shares) {
    const p = posGet(pid); if (!p) return err('no such position'); if (!isWallet(to)) return err('recipient must be a 0x address'); const sh = pos(shares);
    if (!sh || (p.holders[lc(wallet)] || 0) < sh - 1e-9) return err('not enough shares'); W(to); add(p.holders, lc(wallet), -sh); add(p.holders, lc(to), sh);
    say('pos', p.sym, `transferred ${p.ticker}`, sh * posValue(p).price); return { ok: true };
  }
  function posList(wallet, pid, shares, px) {
    const p = posGet(pid); if (!p) return err('no such position'); const sh = pos(shares), price = pos(px); if (!sh || !price) return err('enter shares and a price');
    if ((p.holders[lc(wallet)] || 0) < sh - 1e-9) return err('not enough shares'); add(p.holders, lc(wallet), -sh);
    const o = { id: id('o'), pos: pid, seller: lc(wallet), shares: sh, px: price, ts: clock() }; db.orders.push(o); say('pos', p.sym, `listed ${p.ticker} at ${price.toFixed(4)}`, sh * price); return { ok: true, order: o };
  }
  function posCancel(wallet, oid) { const i = db.orders.findIndex((o) => o.id === oid && o.seller === lc(wallet)); if (i < 0) return err('no such order'); const o = db.orders.splice(i, 1)[0], p = posGet(o.pos); if (p) add(p.holders, o.seller, o.shares); return { ok: true }; }
  function posBuy(wallet, oid) {
    const i = db.orders.findIndex((o) => o.id === oid); if (i < 0) return err('order is gone'); const o = db.orders[i], p = posGet(o.pos), w = W(wallet), cost = o.shares * o.px;
    if (o.seller === lc(wallet)) return err('that is your own order'); if (w.usdc < cost) return err('not enough USDC');
    const fee = cost * C.ORDER_FEE; w.usdc -= cost; W(o.seller).usdc += cost - fee; db.fees += fee; db.volume += cost; add(p.holders, lc(wallet), o.shares); db.orders.splice(i, 1);
    say('pos', p.sym, `${p.ticker} changed hands at ${o.px.toFixed(4)}`, cost); return { ok: true, shares: o.shares, cost };
  }
  function posLiquidate(p) {
    const v = posValue(p), rest = Math.max(0, v.equity - v.notional * C.POS_LIQ_FEE);
    for (const o of db.orders.filter((o) => o.pos === p.id)) { add(p.holders, o.seller, o.shares); db.orders.splice(db.orders.indexOf(o), 1); }
    for (const [h, sh] of Object.entries(p.holders)) W(h).usdc += rest * sh / p.shares;
    db.fees += Math.max(0, Math.min(v.equity, v.notional * C.POS_LIQ_FEE)); db.pos.splice(db.pos.indexOf(p), 1); say('pos', p.sym, `${p.ticker} liquidated`, v.notional);
  }
  function posView(p) { const v = posValue(p), m = M(p.sym); return { id: p.id, ticker: p.ticker, sym: p.sym, side: p.side, q: p.q, entry: p.entry, mark: m.mark, shares: p.shares, holders: Object.keys(p.holders).length, minter: p.minter, ts: p.ts, ...v }; }

  // ---------------------------------------------------------------- housekeeping
  function tick() {
    const now = clock();
    for (const p of Object.values(db.pools)) arb(p, M(p.sym));
    if (!V.shares && Object.keys(db.mkt).length) { V.since = now; V.cash = C.VAULT_SEED; V.shares = C.VAULT_SEED; V.holders[PROTOCOL] = C.VAULT_SEED; vaultRebalance(true); V.cash += V.stat.costs; V.stat.costs = 0; }
    else if (V.shares && now - V.lastReb >= C.VAULT_REBALANCE_MS) vaultRebalance(false);
    if (V.shares && (!V.nav.length || now - V.nav[V.nav.length - 1][0] >= 60e3)) { V.nav.push([now, vaultNps()]); if (V.nav.length > 10080) V.nav.shift(); }
    for (const p of db.pos.slice()) { if (p.shares < 1e-9) continue; const v = posValue(p); if (v.equity <= v.maint) posLiquidate(p); }
    for (const o of db.opts.slice()) if (optValue(o).expired) optSettle(o, 'expired');
    for (const s of db.swaps.slice()) { const v = swapValue(s); if (v.expired) swapSettle(s, 'matured'); else if (v.equity <= s.margin * C.SWAP_LIQ) swapSettle(s, 'liquidated'); }
  }

  // ---------------------------------------------------------------- views
  function markets() { return Object.values(db.mkt).map((m) => ({ sym: m.sym, kind: info(m.sym).kind, name: info(m.sym).name, oracle: m.oracle, mark: m.mark, basisBps: basis(m) * 1e4, funding: m.funding, apr: m.funding * HOURS, twapApr: twap(m), apr7: m.apr7 == null ? null : m.apr7, change: m.prev ? (m.oracle / m.prev - 1) * 100 : 0,
    maxLev: m.maxLev, vol24: m.vol24, oi: m.oi, fIdx: m.fIdx, fSupply: db.fsupply[m.sym] || 0, optVol: optVol(m), payFixed: swapQuote(m, 'pay'), receiveFixed: swapQuote(m, 'receive') })).sort((a, b) => rank(a.sym) - rank(b.sym)); }
  function account(addr) {
    const a = lc(addr), w = W(a), out = { wallet: a, usdc: w.usdc, stocks: [], ftokens: [], lps: [], swaps: [], positions: [], orders: [] }; let eq = w.usdc;
    for (const [s, q] of Object.entries(w.stock)) { const v = q * M(s).oracle; out.stocks.push({ sym: s, qty: q, usd: v }); eq += v; }
    for (const [s, q] of Object.entries(w.f)) { const v = q * M(s).fIdx; out.ftokens.push({ sym: s, qty: q, price: M(s).fIdx, usd: v, apr: M(s).funding * HOURS }); eq += v; }
    for (const p of Object.values(db.pools)) { const sh = p.lp[a]; if (sh) { const v = sh * poolNav(p, M(p.sym)) / p.shares; out.lps.push({ sym: p.sym, shares: sh, usd: v }); eq += v; } }
    const vs = V.holders[a] || 0; out.vault = { shares: vs, usd: vs * vaultNps() }; eq += out.vault.usd;
    for (const s of db.swaps) if (s.wallet === a) { const v = swapValue(s); out.swaps.push({ ...s, ...v }); eq += Math.max(0, v.equity); }
    out.options = []; for (const o of db.opts) if (o.wallet === a) { const v = optValue(o); out.options.push({ ...o, ...v }); eq += v.value; }
    for (const p of db.pos) { const sh = p.holders[a]; if (sh) { const v = posView(p); out.positions.push({ ...v, held: sh, usd: sh * v.price }); eq += sh * v.price; } }
    for (const o of db.orders) if (o.seller === a) { const p = posGet(o.pos), v = posView(p); out.orders.push({ ...o, ticker: p.ticker, value: v.price }); eq += o.shares * v.price; }
    out.equity = eq; out.pnl = eq - C.SEED_USDC; return out;
  }
  function stats() {
    const pools = Object.values(db.pools).map(poolView), poolTvl = pools.reduce((a, p) => a + p.tvl, 0), hedged = pools.reduce((a, p) => a + p.hedgeUsd, 0) + Object.entries(V.legs).reduce((a, [s, l]) => a + l.q * M(s).mark, 0);
    const fTvl = Object.entries(db.fsupply).reduce((a, [s, q]) => a + q * M(s).fIdx, 0), posTvl = db.pos.reduce((a, p) => a + Math.max(0, posValue(p).equity), 0), swapNotional = db.swaps.reduce((a, s) => a + s.notional, 0);
    return { tvl: poolTvl + vaultNav() + fTvl + posTvl + db.swaps.reduce((a, s) => a + s.margin, 0), poolTvl, vaultTvl: vaultNav(), fTvl, posTvl, swapNotional, hedged, volume: db.volume, vol24: pools.reduce((a, p) => a + p.vol24, 0), fees: db.fees,
      wallets: Object.keys(db.wallets).length, positions: db.pos.length, swaps: db.swaps.length, options: db.opts.length, optNotional: db.opts.reduce((a, o) => a + o.notional, 0), orders: db.orders.length, markets: Object.keys(db.mkt).length, genesis: db.genesis };
  }
  const orders = () => db.orders.map((o) => { const p = posGet(o.pos), v = posView(p); return { ...o, ticker: p.ticker, sym: p.sym, side: p.side, value: v.price, lev: v.lev, discount: v.price > 0 ? o.px / v.price - 1 : 0 }; });

  // Season 1: every address opens with the same balance, so rank is simply account equity. Addresses that never acted are not ranked.
  function leaderboard(addr) {
    const rows = Object.keys(db.wallets).filter((w) => w !== PROTOCOL).map((w) => { const a = account(w); return { wallet: w, equity: a.equity, pnl: a.pnl, pnlPct: a.pnl / C.SEED_USDC, idle: a.usdc === C.SEED_USDC && a.pnl === 0 }; });
    const ranked = rows.filter((r) => !r.idle).sort((a, b) => b.equity - a.equity).map(({ idle, ...r }, i) => ({ rank: i + 1, ...r }));
    const mine = addr && isWallet(addr) ? lc(addr) : null, me = mine ? ranked.find((r) => r.wallet === mine) || (db.wallets[mine] ? { rank: null, wallet: mine, equity: C.SEED_USDC, pnl: 0, pnlPct: 0 } : null) : null;
    return { season: 1, seed: C.SEED_USDC, traders: ranked.length, top: ranked.slice(0, 50), me };
  }

  return { C, mark, tick, markets, account, stats, hookFee, swap, addLiquidity, removeLiquidity, pools: () => Object.values(db.pools).map(poolView).sort((a, b) => rank(a.sym) - rank(b.sym)), poolNav, leaderboard,
    vaultDeposit, vaultWithdraw, vaultRebalance, vaultView, vaultNav, fBuy, fSell, swapOpen, swapClose, swapValue, swapQuote, twap,
    optBuy, optClose, optQuote, optValue, optVol,
    posOpen, posRedeem, posTransfer, posList, posCancel, posBuy, posValue, positions: () => db.pos.filter((p) => p.shares > 1e-9).map(posView), orders, feed: () => db.feed, W, M };
}

module.exports = { createEngine, MARKETS, INFO, C, PROTOCOL, isWallet };
