// shared pill nav, footer, wallet and helpers for every DELTA page
const X_URL = '{{X_URL}}', GH_URL = '{{GH_URL}}';
// the mark: a delta, one half solid and one half open. Long one side, short the other.
const LOGO = '<svg viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="dlg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".5" stop-color="#c8ccd2"/><stop offset="1" stop-color="#6f747d"/></linearGradient></defs><path d="M20 4 4 35h16Z" fill="url(#dlg)"/><path fill-rule="evenodd" d="M20 4 36 35H20ZM21.7 11.4 33 33.3H21.7Z" fill="url(#dlg)"/><circle cx="20" cy="26" r="2.3" fill="#0b0b0b"/></svg>';
const NAV = [['/hooks', 'Hooks'], ['/vault', 'Vault'], ['/rates', 'Rates'], ['/positions', 'Positions'], ['/leaderboard', 'Leaderboard'], ['/docs', 'Docs']];
const XI = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.9 1.2h3.7l-8 9.2 9.4 12.4h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L.1 1.2h7.6l5.2 6.9 6-6.9Zm-1.3 19.4h2L6.5 3.3H4.3l13.3 17.3Z"/></svg>';
const GI = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z"/></svg>';
const $ = (i) => document.getElementById(i);
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (h, a = 6, b = 4) => (h ? h.slice(0, a) + '…' + h.slice(-b) : '');
const ago = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd'; };
const n = (x, d = 2) => (+x || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (x, d) => { x = +x || 0; const a = Math.abs(x); if (d == null && a >= 1e9) return (x < 0 ? '-' : '') + '$' + n(a / 1e9, 2) + 'B'; if (d == null && a >= 1e6) return (x < 0 ? '-' : '') + '$' + n(a / 1e6, 2) + 'M'; return (x < 0 ? '-$' : '$') + n(a, d == null ? (a >= 10000 ? 0 : 2) : d); };
// a market price: more decimals the smaller it is (EUR 1.0889, copper 5.554, an index 27,086.00)
const px = (x) => { x = +x || 0; const a = Math.abs(x); return (x < 0 ? '-$' : '$') + n(a, a >= 100 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5); };
const KINDS = [['stock', 'Stocks'], ['commodity', 'Commodities'], ['index', 'Indices'], ['fx', 'Currencies']];
// <option>s for a market picker, grouped by kind
const symOptions = (list, label) => KINDS.map(([k, t]) => { const g = list.filter((x) => (x.kind || 'stock') === k); return g.length ? `<optgroup label="${t}">${g.map((x) => `<option value="${x.sym}">${esc(label(x))}</option>`).join('')}</optgroup>` : ''; }).join('');
const named = (x) => x.sym + (x.name && x.kind !== 'stock' ? ' · ' + x.name : '');
const pct = (x, d = 2) => ((+x || 0) * 100).toFixed(d) + '%';
// signed, coloured number; a value that rounds to zero is shown plain
const sgn = (x, f) => { const t = f(Math.abs(x)), z = !/[1-9]/.test(t); return `<span class="${z ? '' : x > 0 ? 'up' : 'dn'}">${z ? '' : x > 0 ? '+' : '-'}${t}</span>`; };
const api = async (u, b) => { try { const r = await fetch(u, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : undefined); return await r.json(); } catch (e) { return { error: 'network error' }; } };
function toast(m) { let t = document.querySelector('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.append(t); } t.textContent = m; t.classList.add('on'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2800); }
function copy(v) { navigator.clipboard.writeText(v).then(() => toast('Copied')); }
function say(m, ok) { const e = $('msg'); if (e) { e.textContent = m || ''; e.className = m ? (ok ? 'ok' : 'bad') : ''; } else if (m) toast(m); }

// ---- wallet: an Elysium address is the account. Balances live on DELTA's ledger. ----
const DW = { addr: (localStorage.getItem('delta_w') || '').toLowerCase(), acct: null, cfg: null, subs: [] };
const onAccount = (f) => { DW.subs.push(f); if (DW.acct) f(DW.acct); };
async function refreshAccount() { if (!DW.addr) return null; const a = await api('/api/account', { wallet: DW.addr }); if (a.error) return null; setAccount(a); return a; }
function setAccount(a) { DW.acct = a; const b = $('wbtn'); if (b) b.innerHTML = `<span class="dot"></span>${short(a.wallet)} · ${usd(a.usdc, 0)}`; DW.subs.forEach((f) => f(a)); }
// every write goes through here: POST, show the result, refresh the account
async function act(u, b, okMsg) { if (!DW.addr) { connect(); return null; } say('…', 1); const r = await api(u, { wallet: DW.addr, ...b }); if (r.error) { say(r.error); return null; } if (r.account) setAccount(r.account); say(typeof okMsg === 'function' ? okMsg(r) : okMsg, 1); return r; }
function setAddr(a) { DW.addr = a.toLowerCase(); localStorage.setItem('delta_w', DW.addr); document.querySelector('.dlg')?.remove(); refreshAccount().then(() => toast('Connected ' + short(DW.addr))); }
async function connectInjected() {
  const eth = window.ethereum; if (!eth) return toast('No browser wallet found. Paste an address instead.');
  try { const [a] = await eth.request({ method: 'eth_requestAccounts' }); const c = DW.cfg.chain, hex = '0x' + c.chainId.toString(16);
    try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] }); }
    catch (e) { if (e && e.code === 4902) await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: hex, chainName: c.name, rpcUrls: [c.rpc], blockExplorerUrls: [c.explorer], nativeCurrency: { name: c.currency, symbol: c.currency, decimals: 18 } }] }).catch(() => {}); }
    if (a) setAddr(a); } catch (e) { toast('Wallet request was declined'); }
}
function connect() {
  if (document.querySelector('.dlg')) return; const d = document.createElement('div'); d.className = 'dlg';
  d.innerHTML = `<div class="card"><span class="kick">// account</span><h3 style="margin-top:8px">${DW.addr ? 'Your account' : 'Connect to DELTA'}</h3>
    <p class="note" style="color:var(--fog);font-size:13.5px;line-height:1.65">Your Elysium address is your account. Each address opens with ${usd(DW.cfg ? DW.cfg.seed : 10000, 0)} USDC on the DELTA ledger. Nothing is sent from your wallet and no approval is requested.</p>
    ${DW.addr ? `<div class="q" style="margin-top:12px"><span>connected</span><span>${short(DW.addr, 10, 8)}</span></div>` : ''}
    <button class="btn pri full" id="cInj">Connect browser wallet</button>
    <div class="f"><div class="lbl">or paste an address</div><input id="cAddr" placeholder="0x…" spellcheck="false" autocomplete="off"></div>
    <div style="display:flex;gap:8px;margin-top:14px"><button class="btn" id="cUse" style="flex:1">Use address</button>${DW.addr ? '<button class="btn" id="cOut">Disconnect</button>' : ''}<button class="btn" id="cX">Close</button></div></div>`;
  document.body.append(d); d.onclick = (e) => { if (e.target === d) d.remove(); };
  $('cX').onclick = () => d.remove(); $('cInj').onclick = connectInjected;
  $('cUse').onclick = () => { const v = $('cAddr').value.trim(); /^0x[a-fA-F0-9]{40}$/.test(v) ? setAddr(v) : toast('That is not a 0x address'); };
  if ($('cOut')) $('cOut').onclick = () => { localStorage.removeItem('delta_w'); location.reload(); };
}

function chrome(active, links) {
  const h = document.createElement('header'); h.className = 'nav';
  h.innerHTML = `<a class="logo" href="/">${LOGO}<span>DELTA</span></a><nav>${(links || NAV).map(([u, l]) => `<a href="${u}" class="${active === u ? 'on' : ''}">${l}</a>`).join('')}<a href="#" class="mob" id="wnav">Account</a></nav><span class="pill"><span class="dot"></span><span id="navh">hyperliquid</span></span>${X_URL ? `<a class="pbtn" style="padding:11px 12px" href="${X_URL}" target="_blank" rel="noopener" aria-label="DELTA on X">${XI}</a>` : ''}${GH_URL ? `<a class="pbtn" style="padding:11px 12px" href="${GH_URL}" target="_blank" rel="noopener" aria-label="DELTA on GitHub">${GI}</a>` : ''}<button class="pbtn ow" id="wbtn">Connect ↗</button><button class="pbtn burger" aria-label="menu">menu</button>`;
  document.body.prepend(h); h.querySelector('.burger').onclick = () => h.classList.toggle('open'); h.querySelectorAll('nav a').forEach((a) => a.addEventListener('click', () => h.classList.remove('open')));
  $('wbtn').onclick = connect; $('wnav').onclick = (e) => { e.preventDefault(); connect(); };
  const f = document.createElement('footer'); f.className = 'foot';
  f.innerHTML = `<div class="wrap"><a class="logo" href="/">${LOGO}<span>DELTA</span></a><div class="fl">${NAV.map(([u, l]) => `<a href="${u}">${l}</a>`).join('')}${X_URL ? `<a href="${X_URL}" target="_blank" rel="noopener">X</a>` : ''}${GH_URL ? `<a href="${GH_URL}" target="_blank" rel="noopener">GitHub</a>` : ''}</div><p>DELTA is a derivatives layer for tokenized stocks, commodities, indices and currencies on Elysium. Every pool, vault, rate and position is marked to Hyperliquid's oracle price, mark price and hourly funding. Leverage and funding-rate products can lose the full margin posted.</p></div>`;
  document.body.append(f);
  api('/api/config').then((c) => { DW.cfg = c; refreshAccount(); });
  const tickH = async () => { const s = await api('/api/stats'); const e = $('navh'); if (e && !s.error) e.textContent = s.live ? s.markets + ' markets live' : 'reconnecting'; };
  tickH(); setInterval(tickH, 6000); setInterval(refreshAccount, 6000); return h;
}
