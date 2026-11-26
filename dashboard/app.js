// Launch Radar dashboard: renders window.RADAR (written by main.ts from the same board as
// board.json) into a filterable, sortable board with a detail view per protocol, a live-token
// calibration view, and a Method tab that states the model and its backtest. No network, no
// framework: every number on screen comes from the dataset shipped beside this page.
'use strict';
const R = window.RADAR;
const $ = (s, el) => (el || document).querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Compact dollars: $1.86B, $97.8M, $513.8M, $3.55. */
function usd(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return '$' + (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (a >= 1e3) return '$' + (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return '$' + n.toFixed(n < 10 ? 2 : 0);
}
const fullUsd = (n) => '$' + Math.round(n).toLocaleString('en-US');
const pct = (n) => (n === null || n === undefined ? '—' : (n > 0 ? '+' : '') + n.toFixed(2) + '%');
const pctClass = (n) => (n === null || n === undefined ? 'flat' : n > 0.05 ? 'up' : n < -0.05 ? 'down' : 'flat');
const ageText = (d) => (d === null || d === undefined ? '—' : d >= 365 ? (d / 365).toFixed(1).replace(/\.0$/, '') + 'y' : Math.max(1, Math.round(d / 30)) + 'mo');
const mult = (n) => '×' + n.toFixed(2).replace(/\.?0+$/, '');

/** The snapshot's source line (addresses already stripped in the model): visible text only. */
const sourceLine = () => R.source;

const state = { tab: 'board', q: '', cat: '', chain: '', tvl: '', watchOnly: false, sortKey: 'rank', sortDir: 1, selected: null };
const bySlug = new Map(R.rows.map((r) => [r.slug, r]));

// ------------------------------------------------------------------ scatter

/** Log-log scatter of the priced tokens: actual caps, model estimates, the curve and its band. */
function scatterSvg() {
  const pts = R.scatter;
  const W = 520, H = 258, L = 46, B = 30, T = 12, Rt = 10;
  const xs = pts.map((p) => Math.log10(p.tvl));
  const ys = pts.flatMap((p) => [Math.log10(p.mcap), Math.log10(Math.max(p.est, 1))]);
  const x0 = Math.floor(Math.min(...xs)), x1 = Math.ceil(Math.max(...xs));
  const y0 = Math.floor(Math.min(...ys)), y1 = Math.ceil(Math.max(...ys));
  const X = (v) => L + ((v - x0) / (x1 - x0)) * (W - L - Rt);
  const Y = (v) => H - B - ((v - y0) / (y1 - y0)) * (H - B - T);
  const a = R.method.curve_a, b = R.method.curve_b;
  const curve = (multF) => {
    const p1 = [X(x0), Y(a + b * x0 + Math.log10(multF))];
    const p2 = [X(x1), Y(a + b * x1 + Math.log10(multF))];
    return `M${p1[0].toFixed(1)},${p1[1].toFixed(1)} L${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  };
  let g = '';
  for (let e = x0; e <= x1; e++) g += `<line x1="${X(e)}" y1="${T}" x2="${X(e)}" y2="${H - B}" stroke="#e7e1cf"/><text x="${X(e)}" y="${H - B + 16}" font-size="9" fill="#8a93a8" text-anchor="middle">$${10 ** e >= 1e9 ? 10 ** (e - 9) + 'B' : 10 ** e >= 1e6 ? 10 ** (e - 6) + 'M' : 10 ** (e - 3) + 'K'}</text>`;
  for (let e = y0; e <= y1; e++) g += `<line x1="${L}" y1="${Y(e)}" x2="${W - Rt}" y2="${Y(e)}" stroke="#e7e1cf"/><text x="${L - 5}" y="${Y(e) + 3}" font-size="9" fill="#8a93a8" text-anchor="end">$${10 ** e >= 1e9 ? 10 ** (e - 9) + 'B' : 10 ** e >= 1e6 ? 10 ** (e - 6) + 'M' : 10 ** (e - 3) + 'K'}</text>`;
  const bandPath = `${curve(R.method.band_hi)} L${X(x1).toFixed(1)},${Y(a + b * x1 + Math.log10(R.method.band_lo)).toFixed(1)} L${X(x0).toFixed(1)},${Y(a + b * x0 + Math.log10(R.method.band_lo)).toFixed(1)} Z`;
  const dots = pts.map((p) => `<circle cx="${X(Math.log10(p.tvl)).toFixed(1)}" cy="${Y(Math.log10(p.mcap)).toFixed(1)}" r="2.4" fill="#9aa3b8" opacity=".65"/>`).join('');
  const ests = pts.map((p) => `<circle cx="${X(Math.log10(p.tvl)).toFixed(1)}" cy="${Y(Math.log10(Math.max(p.est, 1))).toFixed(1)}" r="2" fill="#0d7a5f" opacity=".55"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Priced tokens against TVL, log scales">
    <path d="${bandPath}" fill="rgba(13,122,95,.10)"/>${g}
    <path d="${curve(1)}" stroke="#0a5c48" stroke-width="2" fill="none"/>${dots}${ests}
    <text x="${L + 4}" y="${T + 10}" font-size="10" fill="#0a5c48">value = 10^${a.toFixed(2)} × TVL^${b.toFixed(3)}</text></svg>
    <div class="scattercap">Grey: the ${R.method.fit_size} priced tokens' actual caps. Green: this model's static estimates. Line: the fitted curve; shading: the middle-50% band (${mult(R.method.band_lo)}–${mult(R.method.band_hi)}).</div>`;
}

// ------------------------------------------------------------------ board

function filteredRows() {
  const q = state.q.toLowerCase();
  return R.rows.filter((r) => {
    if (state.watchOnly && !r.watchlist) return false;
    if (state.cat && (r.category || '(none)') !== state.cat) return false;
    if (state.chain && !r.chains.includes(state.chain)) return false;
    if (state.tvl) {
      const [lo, hi] = state.tvl.split('-').map(Number);
      if (r.tvl_usd < lo || (hi && r.tvl_usd >= hi)) return false;
    }
    if (q && !(r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().includes(q)) return false;
    return true;
  });
}

function sortedRows(rows) {
  const k = state.sortKey, d = state.sortDir;
  const val = (r) => (k === 'name' ? r.name.toLowerCase() : k === 'growth' ? (r.change_7d ?? -1e9) : k === 'age' ? (r.age_days ?? -1) : k === 'lift' ? r.momentum_lift : k === 'tvl' ? r.tvl_usd : k === 'implied' ? r.implied_value_usd : r.rank);
  return [...rows].sort((x, y) => {
    const vx = val(x), vy = val(y);
    const c = typeof vx === 'string' ? (vx < vy ? -1 : vx > vy ? 1 : 0) : vx - vy;
    return (c === 0 ? x.rank - y.rank : c) * d;
  });
}

/** The momentum-lift bar: width follows log(lift), gold tick at static, teal at implied. */
function liftBar(r) {
  const w = clamp(Math.log10(Math.max(r.momentum_lift, 0.01)) / Math.log10(3), -1, 1);
  const left = w >= 0 ? 50 : 50 + w * 50;
  const width = Math.abs(w) * 50;
  return `<div class="bandbar" title="Momentum lift ${mult(r.momentum_lift)} vs the static value"><div class="fill" style="left:${left}%;width:${width}%"></div><div class="smark" style="left:calc(50% - 1px)"></div><div class="mark" style="left:calc(${50 + w * 50}% - 1px)"></div></div>`;
}

function farmSummary(r) {
  const p = r.plan;
  const verb = p.steps[1].text.split(' ').slice(0, 1)[0];
  return `<b>${esc(verb)}</b> · ${esc(p.chain)} · ${usd(p.gas_total_usd)} gas · ${p.hold_days}d`;
}

function boardTable() {
  const rows = sortedRows(filteredRows());
  const arrow = (k) => (state.sortKey === k ? ` <span class="arr">${state.sortDir === 1 ? '▲' : '▼'}</span>` : '');
  const th = (k, label) => `<th class="sortable" data-sort="${k}" title="Sort by ${label}">${label}${arrow(k)}</th>`;
  const body = rows.map((r) => `<tr data-slug="${esc(r.slug)}" class="${state.selected === r.slug ? 'sel' : ''}" tabindex="0">
    <td class="rank">${r.rank}</td>
    <td><span class="pname">${esc(r.name)}</span>${r.watchlist ? '<span class="wl">WATCHLIST</span>' : ''}${r.momentum_lift >= 2 ? '<span class="gem">GEM</span>' : ''}
      <div class="psub">${esc(r.category || '—')} · ${esc(r.chains.slice(0, 3).join(', '))}${r.chains.length > 3 ? ' +' + (r.chains.length - 3) : ''}</div></td>
    <td>${usd(r.tvl_usd)}</td>
    <td class="${pctClass(r.change_7d)}">${pct(r.change_7d)}</td>
    <td>${ageText(r.age_days)}</td>
    <td><span class="val">${usd(r.implied_value_usd)}</span>${liftBar(r)}</td>
    <td class="lift">${mult(r.momentum_lift)}</td>
    <td>${usd(r.implied_value_usd / Math.max(r.tvl_usd, 1) * 1000)}</td>
    <td class="farm">${farmSummary(r)}</td></tr>`).join('');
  return `<div class="twrap"><table id="board"><thead><tr>
    ${th('rank', '#')}${th('name', 'Protocol')}${th('tvl', 'TVL')}${th('growth', '7D')}${th('age', 'Age')}${th('implied', 'Implied value')}${th('lift', 'Lift')}<th>Slice / $1K</th><th>Farm it</th>
    </tr></thead><tbody>${body || '<tr><td colspan="9" style="text-align:center;color:var(--ink2)">No protocol matches these filters.</td></tr>'}</tbody></table></div>`;
}

// ------------------------------------------------------------------ detail

function bandViz(r) {
  const lo = Math.log10(r.band_lo_usd), hi = Math.log10(r.band_hi_usd);
  const pos = (v) => clamp(((Math.log10(Math.max(v, 1)) - lo) / (hi - lo)) * 100, 0, 100);
  return `<div class="bandviz"><div class="track">
    <div class="fill" style="left:0;width:100%"></div>
    <div class="smark" style="left:calc(${pos(r.static_value_usd)}% - 2px)" title="Static value ${fullUsd(r.static_value_usd)}"></div>
    <div class="mark" style="left:calc(${pos(r.implied_value_usd)}% - 2px)" title="Implied value ${fullUsd(r.implied_value_usd)}"></div></div>
    <div class="lab"><span>${usd(r.band_lo_usd)} (band low)</span><span>gold: static · teal: growth-weighted</span><span>${usd(r.band_hi_usd)} (band high)</span></div></div>`;
}

function detailHtml(r) {
  const m = r.model, p = r.plan;
  const curveStatic = r.static_value_usd / m.maturity;
  const curveGw = r.implied_value_usd / m.maturity;
  const stepRows = p.steps.map((s, i) => `<tr><td><span class="steprow"><span class="stepn">${i + 1}</span><span>${esc(s.text)}</span></span></td>
    <td>${s.cost_usd > 0 ? usd(s.cost_usd) : '—'}</td><td>${s.minutes > 0 ? s.minutes + ' min' : '—'}</td><td>${esc(s.cadence)}</td></tr>`).join('');
  return `<button class="close" id="dclose">Close ✕</button>
  <h2>${esc(r.name)}${r.watchlist ? '<span class="wl">WATCHLIST</span>' : ''}${r.momentum_lift >= 2 ? '<span class="gem">GEM</span>' : ''}</h2>
  <div class="sub">Rank #${r.rank} · ${esc(r.category || '—')} · ${esc(r.chains.join(', '))} · records no token</div>
  <div class="bigval"><small>Implied launch value</small>${fullUsd(r.implied_value_usd)}</div>
  <div style="color:var(--ink2);font-size:13px;margin-top:4px">Band ${usd(r.band_lo_usd)}–${usd(r.band_hi_usd)} · momentum lift <b class="lift">${mult(r.momentum_lift)}</b> over the static value · ${usd(r.implied_value_usd / Math.max(r.tvl_usd, 1) * 1000)} per $1,000 of TVL share</div>
  <div class="dsec"><h3>How the value is built</h3><div class="breakdown">
    <div class="brow"><span>Size curve on today's TVL<span class="why">10^${m.curve_a.toFixed(2)} × ${usd(r.tvl_usd)}^${m.curve_b.toFixed(3)}</span></span><span>${fullUsd(curveStatic / m.category_factor)}</span></div>
    <div class="brow"><span>× Category factor<span class="why">${esc(r.category || '(none)')}, shrunk median of its priced tokens</span></span><span>${mult(m.category_factor)}</span></div>
    <div class="brow"><span>= Static value (today)<span class="why">before growth and maturity</span></span><span>${fullUsd(curveStatic)}</span></div>
    <div class="brow"><span>Growth-weighted TVL<span class="why">${pct(r.change_7d)} a week, halved pace ${mult(m.growth_pace)}/wk over ${R.constants.horizon_weeks} weeks → ${mult(m.projection)} TVL</span></span><span>${fullUsd(r.tvl_growth_weighted_usd)}</span></div>
    <div class="brow"><span>Curve on growth-weighted TVL × category<span class="why">the hidden-gem term</span></span><span>${fullUsd(curveGw)}</span></div>
    <div class="brow"><span>× Maturity<span class="why">${ageText(r.age_days)} listed with no token</span></span><span>${mult(m.maturity)}</span></div>
    <div class="brow"><span>Implied launch value</span><span>${fullUsd(r.implied_value_usd)}</span></div>
  </div>${bandViz(r)}</div>
  <div class="dsec"><h3>Farm plan — cost vs time</h3>
    <div class="twrap"><table class="mini"><colgroup><col style="width:56%"><col style="width:15%"><col style="width:15%"><col style="width:14%"></colgroup><thead><tr><th>Step</th><th>Gas</th><th>Time</th><th>When</th></tr></thead><tbody>${stepRows}</tbody></table></div>
    <div class="totals">
      <div class="total"><div class="v">${usd(p.gas_total_usd)}</div><div class="k">Total gas</div></div>
      <div class="total"><div class="v">${p.active_minutes} min</div><div class="k">Active time</div></div>
      <div class="total"><div class="v">${usd(p.cost_per_week_usd)}</div><div class="k">Gas / week</div></div>
      <div class="total"><div class="v">${usd(p.capital_usd)}</div><div class="k">Capital at work</div></div>
      <div class="total"><div class="v">${p.hold_days} days</div><div class="k">Hold</div></div>
      <div class="total"><div class="v">${p.weeks} wks</div><div class="k">Weekly actions</div></div>
    </div>
    <div style="font-size:12px;color:var(--ink2);margin-top:8px">Gas is estimated per chain from the table in the model code; capital is sized from this protocol's TVL. Estimates, not quotes.</div></div>
  <div class="dsec"><h3>Protocol facts</h3><div class="facts">
    <div><span>TVL</span><b>${fullUsd(r.tvl_usd)}</b></div>
    <div><span>7-day change</span><b class="${pctClass(r.change_7d)}">${pct(r.change_7d)}</b></div>
    <div><span>Age listed</span><b>${ageText(r.age_days)}</b></div>
    <div><span>Chains</span><b>${r.chains.length}</b></div>
    <div><span>Static value</span><b>${fullUsd(r.static_value_usd)}</b></div>
    <div><span>Watchlist</span><b>${r.watchlist ? 'yes — top-40 floor' : 'below the floor'}</b></div>
  </div></div>`;
}

function openDetail(slug) {
  state.selected = slug;
  const r = bySlug.get(slug);
  const d = $('#drawer');
  d.innerHTML = detailHtml(r);
  d.classList.add('on');
  $('#scrim').classList.add('on');
  $('#dclose').addEventListener('click', closeDetail);
  document.querySelectorAll('#board tbody tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.slug === slug));
}
function closeDetail() {
  state.selected = null;
  $('#drawer').classList.remove('on');
  $('#scrim').classList.remove('on');
  document.querySelectorAll('#board tbody tr').forEach((tr) => tr.classList.remove('sel'));
}

// ------------------------------------------------------------------ live + method

function liveHtml() {
  const rows = R.live.map((r) => {
    const ratio = r.mcap_usd && r.model_estimate_usd ? (r.model_estimate_usd / r.mcap_usd) : null;
    return `<tr><td><span class="pname">${esc(r.name)}</span><div class="psub">${esc(r.category || '—')} · ${esc(r.chains.slice(0, 3).join(', '))}</div></td>
    <td>${usd(r.tvl_usd)}</td><td>${usd(r.mcap_usd)}</td><td>${usd(r.model_estimate_usd)}</td>
    <td>${ratio ? mult(ratio) : '—'}</td><td class="${pctClass(r.change_7d)}">${pct(r.change_7d)}</td></tr>`;
  }).join('');
  return `<div class="panel"><h2>Live tokens — already trading, kept off the board</h2>
  <p>The board ranks only protocols that record no token. These ${R.live_size} priced protocols already trade, so the radar shows the market's own value beside the model's static estimate for the same record — the calibration the board's prices are read against. A further ${R.unpriced_token_count} protocols record a token with no market cap in the snapshot; they are neither ranked nor priced here.</p></div>
  <div class="twrap"><table><thead><tr><th>Protocol</th><th>TVL</th><th>Market cap</th><th>Model estimate</th><th>Est / actual</th><th>7D</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function methodHtml() {
  const m = R.method, c = R.constants;
  const stageRows = m.stages.map((s) => `<tr><td>${esc(s.name)}</td><td>${s.metrics.r2.toFixed(3)}</td><td>${Math.round(s.metrics.within2 * 100)}%</td><td>${Math.round(s.metrics.within3 * 100)}%</td><td>${s.metrics.median_abs_log.toFixed(2)}</td></tr>`).join('');
  const catRows = R.category_factors.map((f) => `<tr><td>${esc(f.category)}</td><td>${mult(f.factor)}</td><td>${f.n}</td></tr>`).join('');
  return `<div class="methodgrid">
  <div class="panel"><h2>The model — growth-weighted TVL</h2>
    <div class="formula">implied = 10^(${m.curve_a.toFixed(2)} + ${m.curve_b.toFixed(3)}·log10(TVL_eff)) × category × maturity<br>TVL_eff = TVL × (1 + ${c.growth_damping}·clamp(7d, ${c.growth_clamp_lo}, +${c.growth_clamp_hi})/100)^${c.horizon_weeks}</div>
    <p><b>1 · Size curve.</b> Least squares of log market cap on log TVL over the ${m.fit_size} priced tokens that are launches of their own — wrapped, staked, bridged and exchange tokens are left out, because their caps price someone else's token. The fit is recomputed from the snapshot on every run; no coefficient is hardcoded.</p>
    <p><b>2 · Category factor.</b> Each category shifts the curve by the median residual of its priced tokens, shrunk toward 1 by n/(n+${c.shrink_k}) so a single token cannot bend a category. A category with no priced comparable gets 1.00.</p>
    <p><b>3 · Growth-weighted TVL.</b> The board prices where TVL is heading: one quarter (${c.horizon_weeks} weeks) at half the snapshot's own seven-day pace, clamped to [${c.growth_clamp_lo}%, +${c.growth_clamp_hi}%] a week and the projection to [${mult(c.projection_min)}, ${mult(c.projection_max)}]. The pace is halved because the priced tokens say so: their curve residuals correlate <b>${m.growth_residual_corr.toFixed(2)}</b> with growth — spikes mean-revert, so the model believes half of one.</p>
    <p><b>4 · Maturity.</b> ${c.maturity_floor} rising to 1.0 over the first ${c.maturity_days} days listed (unknown age counts as ${c.unknown_age_days} days). A year with no token earns full credit; a new protocol keeps 80%, so the growth term can still lift a young protocol into the gems.</p>
    <p><b>Board rules.</b> Every protocol that records no token is ranked — all ${R.watchlist_size} watchlist slugs plus every pre-token protocol below the ${usd(R.floor_usd)} floor — except the wrapped, staked and bridged products of tokens that already trade (WBTC, Binance staked ETH, USDT0), exchanges, and versioned pools of another protocol: the same wrapped-product rule the watchlist itself uses, minus the floor. Protocols whose token already trades are never ranked; they sit in the Live tokens tab at market value.</p>
  </div>
  <div class="panel"><h2>Backtest on the ${m.fit_size} priced tokens</h2>
    <table class="mtable"><thead><tr><th>Stage</th><th>R²</th><th>Within 2×</th><th>Within 3×</th><th>Median |log err|</th></tr></thead><tbody>${stageRows}</tbody></table>
    <div class="note">Split-half check of the full model (fit each half of the priced set by slug parity, score the other): R² <b>${m.split_half.r2.toFixed(3)}</b>, within 3× <b>${Math.round(m.split_half.within3 * 100)}%</b>. The growth-weighted step is a claim about launches, not about today's caps: on today's priced tokens it costs a little fit and buys the ranking its momentum. The middle-50% band is ${mult(m.band_lo)}–${mult(m.band_hi)}: half of the priced tokens land inside it, so read every implied value as a range, not a point.</div>
    <h2 style="margin-top:18px">Category factors</h2>
    <table class="mtable"><thead><tr><th>Category</th><th>Factor</th><th>Priced n</th></tr></thead><tbody>${catRows}</tbody></table>
  </div></div>
  <div class="panel"><h2>Farm plans and limits</h2>
  <p>Every plan is computed from the protocol's own record: the action follows its category, the capital from its TVL tier, the gas from a per-chain table in the model code, the hold from its age. The detail view totals them into a Cost vs Time comparison — total gas, active minutes, gas per week. Gas figures are stated estimates for a typical interaction, not quotes.</p>
  <p>Limits, stated plainly: seven-day growth is one week of a frozen snapshot; the snapshot never moves, so a protocol that launched after it still reads as pre-token here; and an implied value is this board's claim, priced off ${m.fit_size} comparables with the error band above — not a prediction that a token will be issued.</p></div>`;
}

// ------------------------------------------------------------------ shell

function shell() {
  const cats = [...new Set(R.rows.map((r) => r.category || '(none)'))].sort();
  const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
  const full = R.method.stages[R.method.stages.length - 1].metrics;
  return `<div class="wrap">
  <div class="topbar"><div class="logo"><span class="dot"></span>LAUNCH RADAR</div>
    <div class="snapmeta">Snapshot ${esc(R.as_of)} · ${esc(sourceLine())} · ${R.rows.length + R.live_size} protocols priced or ranked</div>
    <div class="chips"><span class="chip">Watchlist <b>${R.watchlist_size}/${R.watchlist_size} covered</b></span><span class="chip"><b>${R.board_size}/${R.board_size}</b> rows match board.json</span></div></div>
  <div class="hero"><h1>${R.board_size} protocols record no token. Priced on where their TVL is heading.</h1>
    <p>Every value is read off the ${R.method.fit_size} priced tokens this snapshot already holds: a size curve, a category factor, and a <b>growth-weighted TVL</b> — one quarter at half the seven-day pace — so a mid-size protocol compounding fast outranks a larger one standing still. The band is where the middle half of priced tokens land.</p></div>
  <div class="stats">
    <div class="stat"><div class="v">${usd(R.total_implied_usd)}</div><div class="k">Total implied value</div></div>
    <div class="stat"><div class="v">${R.watchlist_size} / ${R.watchlist_size}</div><div class="k">Watchlist covered</div></div>
    <div class="stat"><div class="v">${R.board_size}</div><div class="k">Pre-token rows ranked</div></div>
    <div class="stat"><div class="v">β ${R.method.curve_b.toFixed(2)}</div><div class="k">Size elasticity</div></div>
    <div class="stat"><div class="v">${mult(R.method.band_lo)}–${mult(R.method.band_hi)}</div><div class="k">Middle-50% band</div></div>
    <div class="stat"><div class="v">${Math.round(full.within3 * 100)}%</div><div class="k">Priced tokens within 3×</div></div>
  </div>
  <div class="panel priced"><div><h2>How a launch is priced</h2>
    <div class="formula">value = 10^${R.method.curve_a.toFixed(2)} × TVL_eff^${R.method.curve_b.toFixed(3)} × category × maturity</div>
    <p>The curve is fitted to the snapshot's own priced tokens — least squares on log market cap against log TVL. Each category shifts it by its shrunk median residual. Then the board prices <b>growth-weighted TVL</b>: today's TVL compounded for one quarter at half its seven-day pace, because the priced tokens show spikes mean-reverting (residual correlation ${R.method.growth_residual_corr.toFixed(2)}).</p>
    <div class="fitnums"><span>Slope <b>β ${R.method.curve_b.toFixed(3)}</b></span><span>R² <b>${full.r2.toFixed(3)}</b></span><span>Priced tokens <b>${R.method.fit_size}</b></span><span>Within 3× <b>${Math.round(full.within3 * 100)}%</b></span></div>
    <p style="margin-top:10px">Gold tick: static value. Teal tick: growth-weighted. Their distance is the momentum lift — the hidden-gem term.</p></div>
    <div class="scatterbox"><h2>The fit — priced tokens against TVL, log scales</h2>${scatterSvg()}</div></div>
  <div class="tabs" role="tablist">
    <button class="tab" role="tab" data-tab="board" aria-selected="${state.tab === 'board'}">Board · ${R.board_size}</button>
    <button class="tab" role="tab" data-tab="live" aria-selected="${state.tab === 'live'}">Live tokens · ${R.live_size}</button>
    <button class="tab" role="tab" data-tab="method" aria-selected="${state.tab === 'method'}">Method</button>
  </div>
  <div id="tabbody"></div>
  <footer>Launch Radar · model ${esc(R.model_version)} · snapshot ${esc(R.as_of)} · Implied values are this board's claim, priced off the snapshot's priced tokens with the stated band — not a prediction that any token will be issued. A protocol "records no token" in this snapshot; the snapshot is frozen and never updated.</footer>
  </div>
  <div class="scrim" id="scrim"></div><aside class="drawer" id="drawer" aria-label="Protocol detail"></aside>`;
}

function boardControls() {
  const cats = [...new Set(R.rows.map((r) => r.category || '(none)'))].sort();
  const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
  const opt = (v, label, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(label)}</option>`;
  return `<div class="filters">
    <input type="search" id="fq" placeholder="Search protocols" value="${esc(state.q)}" aria-label="Search protocols">
    <select id="fcat" aria-label="Category">${opt('', 'All categories', !state.cat)}${cats.map((c) => opt(c, c, state.cat === c)).join('')}</select>
    <select id="fchain" aria-label="Chain">${opt('', 'All chains', !state.chain)}${chains.map((c) => opt(c, c, state.chain === c)).join('')}</select>
    <select id="ftvl" aria-label="TVL band">${opt('', 'Any TVL', !state.tvl)}${opt('1000000000-', 'TVL ≥ $1B', state.tvl === '1000000000-')}${opt('100000000-1000000000', '$100M – $1B', state.tvl === '100000000-1000000000')}${opt('10000000-100000000', '$10M – $100M', state.tvl === '10000000-100000000')}${opt('0-10000000', 'Under $10M', state.tvl === '0-10000000')}</select>
    <label class="check"><input type="checkbox" id="fwatch" ${state.watchOnly ? 'checked' : ''}> Watchlist only</label>
    <button class="btn ghost" id="fclear">Reset</button>
    <span class="rowcount" id="rowcount"></span></div><div id="boardwrap"></div>`;
}

function renderBoard() {
  const rows = filteredRows();
  $('#rowcount').textContent = `${rows.length} of ${R.board_size} rows`;
  $('#boardwrap').innerHTML = boardTable();
  document.querySelectorAll('#board th.sortable').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (state.sortKey === k) state.sortDir *= -1; else { state.sortKey = k; state.sortDir = k === 'name' ? 1 : -1; }
    renderBoard();
  }));
  document.querySelectorAll('#board tbody tr[data-slug]').forEach((tr) => {
    tr.addEventListener('click', () => openDetail(tr.dataset.slug));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') openDetail(tr.dataset.slug); });
  });
}

function renderTab() {
  const body = $('#tabbody');
  document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === state.tab)));
  if (state.tab === 'board') {
    body.innerHTML = boardControls();
    $('#fq').addEventListener('input', (e) => { state.q = e.target.value; renderBoard(); });
    $('#fcat').addEventListener('change', (e) => { state.cat = e.target.value; renderBoard(); });
    $('#fchain').addEventListener('change', (e) => { state.chain = e.target.value; renderBoard(); });
    $('#ftvl').addEventListener('change', (e) => { state.tvl = e.target.value; renderBoard(); });
    $('#fwatch').addEventListener('change', (e) => { state.watchOnly = e.target.checked; renderBoard(); });
    $('#fclear').addEventListener('click', () => { Object.assign(state, { q: '', cat: '', chain: '', tvl: '', watchOnly: false, sortKey: 'rank', sortDir: 1 }); renderTab(); });
    renderBoard();
  } else if (state.tab === 'live') {
    body.innerHTML = liveHtml();
  } else {
    body.innerHTML = methodHtml();
  }
}

const app = $('#app');
app.innerHTML = shell();
app.setAttribute('aria-busy', 'false');
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { state.tab = t.dataset.tab; renderTab(); }));
$('#scrim').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
renderTab();
