// node --test: the engine's accounting, on a fake clock and hand-fed prices.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createEngine, C, PROTOCOL } = require('../server/engine');

const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)), `${a} !~ ${b}`);
function boot(rows) {
  let t = 1.7e12; const db = {}, eng = createEngine(db, { now: () => t });
  const base = rows || [{ sym: 'TSLA', oracle: 400, mark: 400.4, funding: 0.0001, maxLev: 20 }, { sym: 'NVDA', oracle: 150, mark: 150.03, funding: 0.00002, maxLev: 10 }, { sym: 'AAPL', oracle: 360, mark: 359.9, funding: -0.00005, maxLev: 20 }];
  const feed = (over = {}, secs = 0) => { t += secs * 1000; eng.mark(base.map((r) => Object.assign(r, over[r.sym] || {})).map((r) => ({ ...r }))); };
  feed(); return { db, eng, feed, adv: (s) => { t += s * 1000; } };
}
// every USDC on the ledger: wallets, protocol-owned liquidity and vault shares, protocol fees
const wealth = ({ db, eng }) => { const v = eng.vaultView(); return Object.keys(db.wallets).reduce((a, w) => a + eng.account(w).equity, 0) + eng.pools().reduce((a, p) => a + p.tvl * p.protocolOwned, 0) + v.nav * v.protocolOwned + db.fees; };

test('a new wallet starts with the seed balance', () => { const s = boot(); assert.equal(s.eng.account(A).usdc, C.SEED_USDC); });

test('pools seed at the oracle price, fully hedged', () => {
  const { eng } = boot(), p = eng.pools().find((x) => x.sym === 'TSLA');
  near(p.price, 400); near(p.hedge, -p.stock); near(p.tvl, C.POOL_SEED, 1e-3); assert.equal(p.protocolOwned, 1);
});

test('hook fee widens with the basis and is capped', () => {
  const { eng } = boot();
  near(eng.hookFee(eng.M('TSLA')), C.BASE_FEE + 0.001);
  near(eng.hookFee({ oracle: 100, mark: 100 }), C.BASE_FEE);
  assert.equal(eng.hookFee({ oracle: 100, mark: 110 }), C.MAX_FEE);
});

test('a buy moves the price up, pays the fee and resizes the hedge', () => {
  const { eng } = boot(), before = eng.pools().find((x) => x.sym === 'TSLA');
  const r = eng.swap(A, 'TSLA', 'buy', 1000); assert.ok(r.ok);
  const after = eng.pools().find((x) => x.sym === 'TSLA');
  assert.ok(after.price > before.price); assert.ok(r.out > 0 && r.out < 1000 / 400);
  near(after.hedge, -after.stock); assert.ok(r.hedge > 0, 'pool holds less stock, so the short shrinks');
  near(eng.account(A).stocks[0].qty, r.out); near(eng.account(A).usdc, 9000);
});

test('selling needs the stock, and round trips cost about two fees', () => {
  const { eng } = boot(); assert.ok(eng.swap(A, 'TSLA', 'sell', 1).error);
  const r = eng.swap(A, 'TSLA', 'buy', 1000); eng.swap(A, 'TSLA', 'sell', r.out);
  const lost = 10000 - eng.account(A).usdc; assert.ok(lost > 0 && lost < 1000 * 0.006, 'lost ' + lost);
});

test('oversized swaps and bad input are refused', () => {
  const { eng } = boot();
  assert.ok(eng.swap(A, 'TSLA', 'buy', 0).error); assert.ok(eng.swap(A, 'TSLA', 'buy', 1e9).error); assert.ok(eng.swap(A, 'ZZZ', 'buy', 10).error); assert.ok(eng.swap(A, 'TSLA', 'buy', -5).error);
});

test('arbitrage pulls the pool back inside the fee band and LPs earn the fee', () => {
  const s = boot(); s.feed({ TSLA: { oracle: 420, mark: 420.4 } }, 3);
  const p = s.eng.pools().find((x) => x.sym === 'TSLA'), f = s.eng.hookFee(s.eng.M('TSLA'));
  assert.ok(p.price >= 420 * (1 - f) - 1e-6 && p.price <= 420 * (1 + f) + 1e-6); assert.ok(p.fees > 0); near(p.hedge, -p.stock);
});

test('a hedged pool is delta neutral: a 20% rally barely moves LP value', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0, maxLev: 20 }]); let px = 400;
  for (let i = 0; i < 200; i++) { px *= 1.0009; s.feed({ TSLA: { oracle: px, mark: px } }, 3); }
  const p = s.eng.pools()[0]; assert.ok(px > 478); assert.ok(Math.abs(p.tvl / C.POOL_SEED - 1) < 0.01, 'tvl ' + p.tvl);
});

test('the pool hedge collects funding', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0001, maxLev: 20 }]); s.feed({}, 300); s.feed({}, 300);
  const p = s.eng.pools()[0]; near(p.fundingEarned, (C.POOL_SEED / 2) * 0.0001 * 600 / 3600, 1e-3);
});

test('adding and removing liquidity returns the deposit less costs', () => {
  const { eng } = boot(); const r = eng.addLiquidity(A, 'TSLA', 5000); assert.ok(r.ok); near(eng.account(A).lps[0].usd, 5000, 1e-3);
  const p = eng.pools().find((x) => x.sym === 'TSLA'); near(p.hedge, -p.stock); assert.ok(p.protocolOwned < 1);
  eng.removeLiquidity(A, 'TSLA', 100); const u = eng.account(A).usdc; assert.ok(u > 9990 && u <= 10000, 'got ' + u); assert.equal(eng.account(A).lps.length, 0);
  assert.ok(eng.removeLiquidity(A, 'TSLA', 100).error);
});

test('the vault holds only positive-funding names, weighted by rate and capped', () => {
  const { eng } = boot(), v = eng.vaultView(); assert.deepEqual(v.legs.map((l) => l.sym).sort(), ['NVDA', 'TSLA']);
  for (const l of v.legs) assert.ok(l.weight <= C.VAULT_CAP * C.VAULT_DEPLOY + 1e-3); near(v.nps, 1, 1e-3); assert.equal(v.protocolOwned, 1);
});

test('vault NAV earns funding and ignores a parallel move in spot and perp', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0002, maxLev: 20 }]); const n0 = s.eng.vaultNav(), leg = s.eng.vaultView().legs[0];
  s.feed({ TSLA: { oracle: 440, mark: 440 } }, 300);
  near(s.eng.vaultNav() - n0, leg.q * 400 * 0.0002 * 300 / 3600, 1e-3);
});

test('the vault loses when the basis widens and gains it back when it closes', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 1e-12, maxLev: 20 }]); const n0 = s.eng.vaultNav(), q = s.eng.vaultView().legs[0].q;
  s.feed({ TSLA: { mark: 402 } }, 3); near(s.eng.vaultNav() - n0, -q * 2, 1e-6); s.feed({ TSLA: { mark: 400 } }, 3); near(s.eng.vaultNav(), n0, 1e-9);
});

test('vault deposit and withdrawal are priced at NAV and do not dilute holders', () => {
  const { eng } = boot(), nps0 = eng.vaultView().nps; const d = eng.vaultDeposit(A, 4000); assert.ok(d.ok); near(eng.vaultView().nps, nps0, 1e-9);
  near(eng.account(A).vault.usd, 4000, 1e-3); const w = eng.vaultWithdraw(A, 50); assert.ok(w.usdc > 1995 && w.usdc < 2000); near(eng.vaultView().nps, nps0, 1e-9);
  assert.ok(eng.vaultWithdraw(B, 100).error); assert.ok(eng.vaultDeposit(A, 1e9).error);
});

test('the vault rebalances hourly toward the best funding', () => {
  const s = boot(); for (let i = 0; i < 70; i++) s.feed({ NVDA: { funding: 0.0005 } }, 60);
  const v = s.eng.vaultView(); assert.equal(v.legs[0].sym, 'NVDA');
});

test('fTokens track the funding index both ways', () => {
  const s = boot(); const b = s.eng.fBuy(A, 'TSLA', 1000); near(b.qty, 1000 * (1 - C.FTOKEN_FEE));
  for (let i = 0; i < 12; i++) s.feed({}, 300);
  near(s.eng.M('TSLA').fIdx, Math.pow(1 + 0.0001 * 300 / 3600, 12)); assert.ok(s.eng.M('AAPL').fIdx < 1);
  const r = s.eng.fSell(A, 'TSLA', 100); near(r.usdc, b.qty * s.eng.M('TSLA').fIdx * (1 - C.FTOKEN_FEE)); assert.equal(s.eng.account(A).ftokens.length, 0);
});

test('a pay-fixed swap gains when funding rises and a receiver loses the same', () => {
  const s = boot(); const a = s.eng.swapOpen(A, 'TSLA', 'pay', 20000), b = s.eng.swapOpen(B, 'TSLA', 'receive', 20000); assert.ok(a.ok && b.ok);
  near(a.swap.fixed - b.swap.fixed, 2 * C.SWAP_SPREAD); near(a.swap.margin, 1000);
  for (let i = 0; i < 70; i++) s.feed({ TSLA: { funding: 0.00011 } }, 60);
  const va = s.eng.account(A).swaps[0], vb = s.eng.account(B).swaps[0]; assert.ok(va.pnl > 0 && vb.pnl < 0);
  near(va.pnl + vb.pnl, -20000 * 2 * C.SWAP_SPREAD * (30 / 365), 1e-3);
  const c = s.eng.swapClose(A, a.swap.id); near(c.pnl, va.pnl, 1e-6); assert.ok(s.eng.swapClose(A, a.swap.id).error);
});

test('swaps mature at the tenor and are liquidated when margin is spent', () => {
  const s = boot(); s.eng.swapOpen(A, 'NVDA', 'receive', 10000); s.eng.swapOpen(B, 'TSLA', 'receive', 50000);
  for (let i = 0; i < 70; i++) s.feed({ TSLA: { funding: 0.002 } }, 60);
  assert.equal(s.eng.account(B).swaps.length, 0, 'receiver liquidated when funding jumps'); assert.ok(s.eng.account(B).usdc < 10000);
  s.adv(31 * 86400); s.feed({}, 1); assert.equal(s.eng.account(A).swaps.length, 0, 'matured');
});

test('a position token is priced at equity per share', () => {
  const s = boot(); const r = s.eng.posOpen(A, 'TSLA', 'long', 5000, 5); assert.ok(r.ok); assert.match(r.position.ticker, /^pTSLA-5L-/);
  near(s.eng.account(A).usdc, 10000 - 1000 - 5000 * C.POS_FEE); s.feed({ TSLA: { mark: 404.404 } }, 0);
  const v = s.eng.positions()[0]; near(v.pnl, 5000 * 0.01, 1e-6); near(v.price, 1.05, 1e-6); near(v.shares, 1000);
});

test('longs pay funding, shorts receive it', () => {
  const s = boot(); s.eng.posOpen(A, 'TSLA', 'long', 4004, 4); s.eng.posOpen(B, 'TSLA', 'short', 4004, 4); s.feed({}, 300); s.feed({}, 300);
  const [l, sh] = s.eng.positions(); near(l.funding, -10 * 400.4 * 0.0001 * 600 / 3600, 1e-6); near(sh.funding, -l.funding);
});

test('shares transfer, list, sell and redeem', () => {
  const s = boot(); const id = s.eng.posOpen(A, 'NVDA', 'short', 2000, 2).position.id;
  assert.ok(s.eng.posTransfer(A, id, 'nope', 10).error); assert.ok(s.eng.posTransfer(A, id, B, 250).ok); near(s.eng.account(B).positions[0].held, 250);
  const o = s.eng.posList(A, id, 500, 0.9); assert.ok(o.ok); near(s.eng.account(A).positions[0].held, 250); assert.equal(s.eng.orders().length, 1);
  assert.ok(s.eng.posBuy(A, o.order.id).error, 'own order'); const b = s.eng.posBuy(B, o.order.id); assert.ok(b.ok); near(b.cost, 450);
  near(s.eng.account(B).positions[0].held, 750); near(s.eng.account(A).usdc, 10000 - 1000 - 2000 * C.POS_FEE + 450 * (1 - C.ORDER_FEE));
  const r = s.eng.posRedeem(B, id, 100); assert.ok(r.usdc > 740 && r.usdc < 750); near(s.eng.positions()[0].shares, 250);
  s.eng.posRedeem(A, id, 100); assert.equal(s.eng.positions().length, 0);
});

test('a listed order can be cancelled and returns the shares', () => {
  const s = boot(); const id = s.eng.posOpen(A, 'TSLA', 'long', 1000, 2).position.id, o = s.eng.posList(A, id, 100, 1.2).order;
  assert.ok(s.eng.posCancel(B, o.id).error); assert.ok(s.eng.posCancel(A, o.id).ok); near(s.eng.account(A).positions[0].held, 500);
});

test('an underwater position is liquidated and every holder is paid pro rata', () => {
  const s = boot(); const id = s.eng.posOpen(A, 'TSLA', 'long', 10000, 10).position.id; s.eng.posTransfer(A, id, B, 500); s.eng.posList(A, id, 100, 1);
  const a0 = s.eng.account(A).usdc; s.feed({ TSLA: { oracle: 365, mark: 365 } }, 3);
  assert.equal(s.eng.positions().length, 0); assert.equal(s.eng.orders().length, 0);
  const ga = s.eng.account(A).usdc - a0, gb = s.eng.account(B).usdc - 10000; assert.ok(ga >= 0 && gb >= 0); near(ga, gb, 1e-9);
});

test('no action creates money: total wealth only falls by fees and costs', () => {
  const s = boot(); const w0 = () => wealth(s); s.eng.account(A); s.eng.account(B); const start = w0();
  s.eng.swap(A, 'TSLA', 'buy', 2000); s.eng.addLiquidity(A, 'NVDA', 1500); s.eng.vaultDeposit(B, 3000); s.eng.fBuy(B, 'TSLA', 500); s.eng.posOpen(A, 'AAPL', 'short', 3000, 3);
  const after = w0(); assert.ok(after <= start + 1e-6 && after > start - 12, `${start} -> ${after}`);
});

test('a cap pays what funding runs above the strike, a floor what it runs below', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0001, maxLev: 20 }]); const apr = 0.0001 * 8760;
  const c = s.eng.optBuy(A, 'TSLA', 'cap', 10000, 50), f = s.eng.optBuy(B, 'TSLA', 'floor', 10000, 50); assert.ok(c.ok && f.ok);
  near(s.eng.account(A).usdc, 10000 - c.option.premium); assert.ok(c.option.premium > f.option.premium, 'the cap is in the money, the floor is not');
  for (let i = 0; i < 288; i++) s.feed({}, 300);
  const va = s.eng.account(A).options[0], vb = s.eng.account(B).options[0], yr = 86400 / (365 * 86400);
  near(va.value, 10000 * (apr - 0.5) * yr, 1e-3); assert.equal(vb.value, 0); near(va.avg, apr, 1e-3);
});

test('put-call parity holds and a far strike costs less', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0001, maxLev: 20 }]); const m = s.eng.M('TSLA'), F = s.eng.twap(m), T = C.OPT_TENOR_DAYS / 365, sp = 1 + C.OPT_SPREAD;
  for (const k of [0.2, F, 1.6]) near(s.eng.optQuote(m, 'cap', k, 1e4) - s.eng.optQuote(m, 'floor', k, 1e4), (F - k) * 1e4 * T * sp, 1e-4);
  assert.ok(s.eng.optQuote(m, 'cap', 1.6, 1e4) < s.eng.optQuote(m, 'cap', F, 1e4)); assert.ok(s.eng.optQuote(m, 'floor', 0.2, 1e4) < s.eng.optQuote(m, 'floor', F, 1e4));
});

test('an option can be exercised early, expires after 7 days and never costs more than its premium', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0002, maxLev: 20 }]); const c = s.eng.optBuy(A, 'TSLA', 'cap', 20000, 100), f = s.eng.optBuy(B, 'TSLA', 'floor', 20000, 100);
  s.feed({}, 300); s.feed({}, 300); const u0 = s.eng.account(A).usdc, r = s.eng.optClose(A, c.option.id); assert.ok(r.usdc > 0); near(s.eng.account(A).usdc, u0 + r.usdc); assert.ok(s.eng.optClose(A, c.option.id).error);
  s.adv(8 * 86400); s.feed({}, 1); assert.equal(s.eng.account(B).options.length, 0); near(s.eng.account(B).usdc, 10000 - f.option.premium, 1e-9);
});

test('option input is validated', () => {
  const { eng } = boot(); assert.ok(eng.optBuy(A, 'ZZZ', 'cap', 1000, 10).error); assert.ok(eng.optBuy(A, 'TSLA', 'cap', 0, 10).error); assert.ok(eng.optBuy(A, 'TSLA', 'cap', 1000, 'x').error);
  assert.ok(eng.optBuy(A, 'TSLA', 'cap', 1000, 99999).error); assert.ok(eng.optBuy(A, 'TSLA', 'cap', 1e12, 50).error); assert.ok(eng.optClose(A, 'nope').error);
  const o = eng.optBuy(A, 'TSLA', 'cap', 1000, 100); assert.ok(o.ok, o.error); assert.ok(eng.optClose(A, o.option.id).error, 'nothing to exercise'); assert.equal(eng.account(A).options.length, 1);
});

test('a gap in the price feed does not move swaps or options: the fixed leg runs on accrued time', () => {
  const s = boot([{ sym: 'TSLA', oracle: 400, mark: 400, funding: 0.0001, maxLev: 20 }]); const apr = 0.0001 * 8760;
  s.eng.swapOpen(A, 'TSLA', 'receive', 10000); s.eng.optBuy(B, 'TSLA', 'floor', 10000, apr * 100);
  s.adv(3 * 86400); s.feed({}, 1);
  const sw = s.eng.account(A).swaps[0], op = s.eng.account(B).options[0];
  assert.ok(Math.abs(sw.carry) < 0.01, 'carry ' + sw.carry); assert.ok(op.value < 0.01, 'floor ' + op.value);
});

test('the engine lists 40 markets: 27 stocks, 7 commodities, 3 indices, 3 currencies', () => {
  const { MARKETS, INFO } = require('../server/engine'); assert.equal(MARKETS.length, 40); assert.equal(new Set(MARKETS).size, 40);
  const by = (k) => MARKETS.filter((s) => INFO[s].kind === k).length; assert.deepEqual([by('stock'), by('commodity'), by('index'), by('fx')], [27, 7, 3, 3]);
});

test('a new market on an existing ledger gets its own pool without touching the old ones', () => {
  const s = boot(); s.eng.swap(A, 'TSLA', 'buy', 500); const before = JSON.stringify(s.db.pools.TSLA);
  s.feed({}, 3); const tsla = JSON.stringify(s.db.pools.TSLA);
  s.eng.mark([{ sym: 'GOLD', oracle: 3600, mark: 3601, funding: 0.00002, maxLev: 25 }, { sym: 'EUR', oracle: 1.0889, mark: 1.0889, funding: 0, maxLev: 50 }]);
  assert.equal(JSON.stringify(s.db.pools.TSLA), tsla); assert.ok(before.length > 0);
  const g = s.eng.pools().find((p) => p.sym === 'GOLD'), e = s.eng.pools().find((p) => p.sym === 'EUR');
  near(g.tvl, C.POOL_SEED, 1e-6); near(g.price, 3600); assert.equal(g.kind, 'commodity'); assert.equal(g.name, 'Gold'); near(e.price, 1.0889); assert.equal(e.kind, 'fx');
  assert.deepEqual(s.eng.markets().map((m) => m.sym), ['TSLA', 'NVDA', 'AAPL', 'GOLD', 'EUR'], 'listed in catalogue order');
  assert.ok(s.eng.swap(A, 'EUR', 'buy', 100).ok); assert.ok(s.eng.fBuy(A, 'EUR', 100).ok); near(s.eng.M('EUR').fIdx, 1);
});

test('a zero-funding market is never held by the vault', () => {
  const s = boot([{ sym: 'EUR', oracle: 1.09, mark: 1.09, funding: 0, maxLev: 50 }, { sym: 'GOLD', oracle: 3600, mark: 3600, funding: 0.0001, maxLev: 25 }]);
  assert.deepEqual(s.eng.vaultView().legs.map((l) => l.sym), ['GOLD']);
});

test('the leaderboard ranks active addresses by equity and leaves idle ones out', () => {
  const s = boot(), Cc = '0x' + 'c'.repeat(40); s.eng.account(Cc);
  s.eng.posOpen(A, 'TSLA', 'long', 5000, 5); s.eng.posOpen(B, 'TSLA', 'short', 5000, 5); s.feed({ TSLA: { oracle: 412, mark: 412.4 } }, 3);
  const lb = s.eng.leaderboard(B); assert.equal(lb.season, 1); assert.equal(lb.traders, 2); assert.deepEqual(lb.top.map((r) => r.wallet), [A, B]); assert.deepEqual(lb.top.map((r) => r.rank), [1, 2]);
  assert.ok(lb.top[0].pnl > 0 && lb.top[1].pnl < 0); near(lb.top[0].pnlPct, lb.top[0].pnl / C.SEED_USDC); assert.equal(lb.me.rank, 2);
  assert.equal(s.eng.leaderboard(Cc).me.rank, null, 'idle address is known but unranked'); assert.equal(s.eng.leaderboard('0x' + 'd'.repeat(40)).me, null); assert.equal(s.eng.leaderboard('junk').me, null);
  assert.ok(!lb.top.some((r) => r.wallet === 'protocol'));
});
