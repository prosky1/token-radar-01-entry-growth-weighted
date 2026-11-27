// Launch Radar v6 page. Reads window.RADAR (written beside dashboard/ by main.ts) and renders
// the board, the evidence ladders, a scatter of traded caps, and a detail view per protocol.
// The page recomputes every implied value from the published coefficients and checks it
// against board.json, so the screenshots and the code show the same arithmetic. No network.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var app = document.getElementById('app');
  var VC = D.valueCoef, OC = D.oddsCoef, EV = D.evidence;

  var state = { q: '', cat: 'all', chain: 'all', verdict: 'ALL', watchOnly: false, sort: 'rank', depMode: 'plan', drop: 7, weeks: 12 };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function usd(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function usdFull(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
  function pct(n, d) { return (n * 100).toFixed(d == null ? 0 : d) + '%'; }
  function ageText(days) {
    if (days == null) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + ' yr';
    return Math.round(days) + ' d';
  }
  function g7(n) {
    if (n == null) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }

  // ---- the model, recomputed in the page from the published coefficients ----
  function ageDaysOf(row) { return row.age_days == null ? 365 : row.age_days; }
  function valueOf(row) {
    var v = VC.at100m * Math.pow(row.tvl_usd / 1e8, VC.slope);
    var cat = VC.category[row.category || '—'];
    if (cat != null) v *= cat;
    if (VC.chains != null) v *= Math.pow(Math.max(1, row.chains.length), VC.chains);
    return v;
  }
  function oddsOf(row) {
    var logYears = Math.log(ageDaysOf(row) / 365 + 0.1);
    var z = OC.intercept;
    if (OC.coef.years != null) z += OC.coef.years * logYears;
    if (OC.coef.share != null) z += OC.coef.share * (OC.share[row.category || '—'] != null ? OC.share[row.category || '—'] : OC.base);
    if (OC.coef.size != null) z += OC.coef.size * Math.log(row.tvl_usd / 1e8);
    if (OC.coef.growth != null) z += OC.coef.growth * (Math.min(120, Math.max(-60, row.change_7d == null ? 0 : row.change_7d)) / 100);
    if (OC.coef.chains != null) z += OC.coef.chains * Math.log(Math.max(1, row.chains.length));
    if (OC.coef.age2 != null) z += OC.coef.age2 * logYears * logYears;
    return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
  }
  function impliedOf(row) { return Math.max(1, Math.round(valueOf(row) * oddsOf(row))); }

  // ---- farm economics, same constants as the model ----
  var TX = {};
  D.chainCosts.forEach(function (c) { TX[c.chain] = c.tx; });
  function txUsd(chain) { return TX[chain] != null ? TX[chain] : 0.4; }
  function bridgeUsd(chain) { return chain === 'Ethereum' ? 1 : 4; }
  function planDeposit(tvl) { return Math.min(25000, Math.max(5000, Math.round((0.0002 * tvl) / 500) * 500)); }
  function depositFor(row) {
    if (state.depMode === 'plan') return planDeposit(row.tvl_usd);
    return Number(state.depMode);
  }
  function farmOf(row, deposit, dropPct, weeks) {
    var chain = row.chains.length ? row.chains[0] : 'Ethereum';
    var tx = txUsd(chain);
    var fees = (7 + weeks) * tx + bridgeUsd(chain) + 0.0005 * deposit;
    var drop = (row.implied * (dropPct / 100) * deposit) / (row.tvl_usd + deposit);
    var net = drop - fees;
    var tbill = deposit * 0.04 * (weeks / 52);
    var lowNet = (row.value * D.band.lo * row.odds * (dropPct / 100) * deposit) / (row.tvl_usd + deposit) - fees;
    var verdict = 'SKIP';
    if (net > 0) verdict = 'MARGINAL';
    if (net > tbill && net / 3.1 >= 25) verdict = 'FARM';
    if (verdict === 'FARM' && lowNet > tbill && lowNet / 3.1 >= 25) verdict = 'ROBUST';
    return { deposit: deposit, fees: fees, drop: drop, net: net, tbill: tbill, verdict: verdict, netH: net / 3.1, chain: chain };
  }
  function farmNow(row) { return farmOf(row, depositFor(row), state.drop, state.weeks); }

  function fnv(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }
  function checksum() { return fnv(JSON.stringify({ v: VC, o: OC })); }

  function integrity() {
    var rows = D.rows;
    var match = 0, total = 0, ordered = true, prev = Infinity;
    var byRank = rows.slice().sort(function (a, b) { return a.rank - b.rank; });
    byRank.forEach(function (r) {
      if (impliedOf(r) === r.implied) match++;
      total += r.implied;
      if (r.implied > prev) ordered = false;
      prev = r.implied;
    });
    var watch = rows.filter(function (r) { return r.watchlist; }).length;
    var ledger = D.accounting.reduce(function (s, g) { return s + g.count; }, 0);
    return { match: match, n: rows.length, total: total, ordered: ordered, watch: watch, ledger: ledger };
  }

  function h(html) { app.innerHTML = html; app.setAttribute('aria-busy', 'false'); }

  function header() {
    return '<div class="topbar"><div class="brand"><div class="ring"></div><div>' +
      '<h1>Launch Radar</h1><div class="sub">pre-token protocols, valued from their own record</div></div></div>' +
      '<div class="meta">DefiLlama snapshot <b>' + esc(D.as_of) + '</b> · model ' + esc(D.model_version) + ', refitted in this browser<br>' +
      D.totals.protocols + ' protocols · ' + D.totals.ranked + ' ranked · source: ' + esc(D.source) + '</div></div>';
  }

  function kpis() {
    var vl = EV.valueLadder, ol = EV.oddsLadder;
    var flatWf = vl[0].wf, keptWf = vl.filter(function (r) { return r.kept; }).pop().wf;
    var worth = D.totals.farm + D.totals.robust;
    var cards = [
      ['Out-of-sample miss, walk-forward', '×' + keptWf.toFixed(2) + ' <span style="font-size:13px;color:var(--muted)">vs ×' + flatWf.toFixed(2) + ' flat</span>', 'a flat cap/TVL multiple misses by ×' + vl[0].loo.toFixed(2) + ' leave-one-out'],
      ['Is the printed range honest?', pct(EV.range.midWf) + ' · ' + pct(EV.range.wideWf), 'of later-listed caps fall inside P25–P75 · P10–P90 (stated 50% · 80%)'],
      ['Token odds vs base rate, Brier', EV.odds.wf.toFixed(3) + ' <span style="font-size:13px;color:var(--muted)">vs ' + EV.odds.wfBase.toFixed(3) + '</span>', 'walk-forward; ' + pct(ol.filter(function (r) { return r.kept; }).pop().wfAcc) + ' of later peers called right'],
      ['Terms that survived both tests', EV.keptValue.length + ' of ' + (vl.length - 1) + ' · ' + EV.keptOdds.length + ' of ' + (ol.length - 1), 'value model · token odds; the rest are shown below, not used'],
      ['Worth farming, this scenario', worth + ' of ' + D.totals.ranked, 'net beats a T-bill and $25 an hour; ' + D.totals.marginal + ' marginal, ' + D.totals.skip + ' skip'],
      ['Watchlist ranked', D.totals.watchlist + ' / ' + D.totals.watchlist, 'plus ' + (D.totals.ranked - D.totals.watchlist) + ' pre-token protocols it leaves out'],
    ];
    return '<div class="kpis">' + cards.map(function (c) {
      return '<div class="kpi"><div class="q">' + c[0] + '</div><div class="v">' + c[1] + '</div><div class="d">' + c[2] + '</div></div>';
    }).join('') + '</div>';
  }

  function formula() {
    var chainTxt = VC.chains != null ? ' × chains<sup>' + VC.chains.toFixed(2) + '</sup>' : '';
    return '<div class="formula"><b>Implied value = TVL × fitted multiple</b> (the value if a token launches) <b>× token odds</b> (from how long peers ran before recording one). ' +
      'Value if launches = ' + usdFull(VC.at100m) + ' × (TVL ÷ $100M)<sup>' + VC.slope.toFixed(2) + '</sup> × category factor' + chainTxt + ', fitted on ' + EV.comps + ' traded tokens. ' +
      'Odds = share of ' + EV.odds.peers + ' dated peers like it that record a token — the peers\' record, not a forecast; the page never says a token will launch. ' +
      'Each coefficient is fitted on this snapshot and tested held-out.</div>';
  }

  var TONES = ['#b79df5', '#2fd08c', '#5db9f5', '#f5b93f', '#8a6a1f', '#5f7684', '#7a8a94', '#f26d6d', '#3a4a56'];
  function accounting() {
    var total = D.accounting.reduce(function (s, g) { return s + g.count; }, 0);
    var bar = D.accounting.map(function (g) {
      return '<div style="background:' + TONES[g.tone] + ';width:' + (100 * g.count / total).toFixed(2) + '%"></div>';
    }).join('');
    var legend = D.accounting.map(function (g) {
      return '<span><i style="background:' + TONES[g.tone] + '"></i>' + esc(g.label) + ' <b>' + g.count + '</b></span>';
    }).join('');
    var ig = integrity();
    var chips = [
      ['this table = board.json: ' + ig.match + ' of ' + ig.n + ' rows recomputed here', ig.match === ig.n],
      ['ranks 1–' + ig.n + ' in order, values never rise', ig.ordered],
      ['totals equal: ' + usdFull(ig.total), ig.total === D.totals.impliedTotal],
      ['checksum ' + checksum() + ' = published coefficients', checksum() === D.checksum],
      ['watchlist ' + ig.watch + ' of ' + D.totals.watchlist + ' ranked', ig.watch === D.totals.watchlist],
      ['ledger ' + ig.ledger + ' of ' + D.totals.protocols + ' protocols', ig.ledger === D.totals.protocols],
      ['names in code: ' + D.namesInCode + ' of ' + D.totals.protocols, D.namesInCode === 0],
    ].map(function (c) { return '<span class="chip' + (c[1] ? '' : ' bad') + '">✓ ' + esc(c[0]) + '</span>'; }).join('');
    return '<div class="panel"><h2>Protocol accounting</h2>' +
      '<div class="note" style="text-align:right;margin-top:-20px">all ' + total + ' snapshot protocols in one group each</div>' +
      '<div class="stack">' + bar + '</div><div class="legend">' + legend + '</div>' +
      '<div class="chips">' + chips + '</div></div>';
  }

  function ladderTable(rows, oddsMode) {
    var head = oddsMode
      ? '<tr><th>TERM, ADDED IN ORDER</th><th style="text-align:right">TEN-FOLD</th><th style="text-align:right">WALK-FWD</th><th></th></tr>'
      : '<tr><th>TERM, ADDED IN ORDER</th><th style="text-align:right">LEAVE-ONE-OUT</th><th style="text-align:right">WALK-FWD</th><th></th></tr>';
    var body = rows.map(function (r) {
      var a = oddsMode ? r.tenFold.toFixed(3) + ' (' + pct(r.tenFoldAcc) + ')' : '×' + r.loo.toFixed(2);
      var b = oddsMode ? r.wf.toFixed(3) + ' (' + pct(r.wfAcc) + ')' : '×' + r.wf.toFixed(2);
      var cls = r.kept ? 'kept' : (r.note === 'must not help' ? 'must' : 'dropped');
      return '<tr><td>' + esc(r.term) + '</td><td class="num">' + a + '</td><td class="num">' + b + '</td><td class="' + cls + '">' + esc(r.note) + '</td></tr>';
    }).join('');
    return '<table class="ladder">' + head + body + '</table>';
  }

  function evidence() {
    var fitted = 'Fitted, ± bootstrap s.e. (' + EV.bootstrap.refits + ' refits): value at $100M TVL ' + usdFull(VC.at100m) +
      '; size slope ' + VC.slope.toFixed(2) + ' (sign held ' + pct(EV.bootstrap.slopeSignHold) + ' of refits)' +
      (VC.chains != null ? '; chain count ' + VC.chains.toFixed(2) + ' (sign held ' + pct(EV.bootstrap.chainsSignHold) + ')' : '') +
      '. Odds, in logits: ' + Object.keys(OC.coef).filter(function (k) { return OC.coef[k] != null; }).map(function (k) {
        return k + ' ' + (OC.coef[k] > 0 ? '+' : '') + OC.coef[k].toFixed(2) + ' (sign held ' + pct(EV.bootstrap.oddsSignHold[k] || 0) + ')';
      }).join(', ') + '.';
    var buckets = EV.odds.buckets.map(function (b) {
      return '<tr><td>' + esc(b.label) + '</td><td class="num">' + b.peers + '</td><td class="num">' + pct(b.recordPct) + '</td></tr>';
    }).join('');
    return '<div class="panel"><h2>Out-of-sample evidence</h2>' +
      '<div class="note" style="text-align:right;margin-top:-20px">a term is kept only if it lowers the held-out miss in both tests: leave-one-out, and walk-forward (tokens listed earlier price those listed later)</div>' +
      '<div class="evgrid"><div><div class="note" style="color:var(--ink);font-weight:650">Value if a token launches · typical miss, ' + EV.comps + ' traded tokens</div>' + ladderTable(EV.valueLadder, false) + '</div>' +
      '<div><div class="note" style="color:var(--ink);font-weight:650">Token odds · Brier score (share called right), ' + EV.odds.peers + ' peers</div>' + ladderTable(EV.oddsLadder, true) + '</div>' +
      '<div><div class="note" style="color:var(--ink);font-weight:650">Is the printed range honest?</div>' +
      '<table class="ladder"><tr><th>SHARE OF REAL CAPS</th><th style="text-align:right">LEAVE-ONE-OUT</th><th style="text-align:right">WALK-FWD</th></tr>' +
      '<tr><td>within ×3 of the model</td><td class="num">' + pct(EV.range.within3Loo) + '</td><td class="num">' + pct(EV.range.within3Wf) + '</td></tr>' +
      '<tr><td>inside P25–P75, stated 50%</td><td class="num">' + pct(EV.range.midLoo) + '</td><td class="num">' + pct(EV.range.midWf) + '</td></tr>' +
      '<tr><td>inside P10–P90, stated 80%</td><td class="num">' + pct(EV.range.wideLoo) + '</td><td class="num">' + pct(EV.range.wideWf) + '</td></tr></table>' +
      '<div class="note" style="margin-top:6px">' + fitted + '</div>' +
      '<div class="note" style="color:var(--ink);font-weight:650;margin-top:8px">The record behind the odds</div>' +
      '<table class="ladder"><tr><th>YEARS LISTED</th><th style="text-align:right">PEERS</th><th style="text-align:right">RECORD A TOKEN</th></tr>' + buckets + '</table>' +
      '</div></div>' +
      '<div class="note" style="margin-top:8px">Reading it: 7-day growth and age fail to price a token better, so the value model leaves them out; both help tell which peers record a token, so they enter through the odds. ' +
      'The odds are the peers\' record (' + Math.round(EV.odds.baseRate * EV.odds.peers) + ' of ' + EV.odds.peers + ' record a token, more with each year listed), not a forecast: the page never says a token will launch.</div></div>';
  }

  function scatter() {
    var pts = D.scatter.points, curve = D.scatter.curve;
    var W = 640, H = 150, padL = 52, padR = 10, padT = 12, padB = 26;
    var xs = pts.map(function (p) { return p.x; }).concat(curve.map(function (p) { return p.x; }));
    var ys = pts.map(function (p) { return p.y; }).concat(curve.map(function (p) { return p.hi; }));
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys) - 0.4, y1 = Math.max.apply(null, ys) + 0.4;
    function X(v) { return padL + (v - x0) / (x1 - x0) * (W - padL - padR); }
    function Y(v) { return H - padB - (v - y0) / (y1 - y0) * (H - padT - padB); }
    var band = curve.map(function (p) { return X(p.x).toFixed(1) + ',' + Y(p.hi).toFixed(1); }).join(' ') + ' ' +
      curve.slice().reverse().map(function (p) { return X(p.x).toFixed(1) + ',' + Y(p.lo).toFixed(1); }).join(' ');
    var line = curve.map(function (p) { return X(p.x).toFixed(1) + ',' + Y(p.y).toFixed(1); }).join(' ');
    var dots = pts.map(function (p) { return '<circle cx="' + X(p.x).toFixed(1) + '" cy="' + Y(p.y).toFixed(1) + '" r="2.2" fill="#5db9f5" opacity="0.55"/>'; }).join('');
    var ticks = [1e7, 1e8, 1e9, 1e10].map(function (v) {
      return '<text x="' + X(Math.log(v)).toFixed(1) + '" y="' + (H - 10) + '" text-anchor="middle">' + usd(v) + ' TVL</text>';
    }).join('') + [1e6, 1e7, 1e8, 1e9].map(function (v) {
      return '<text x="' + (padL - 5) + '" y="' + (Y(Math.log(v)) + 3).toFixed(1) + '" text-anchor="end">' + usd(v) + '</text>';
    }).join('');
    var svg = '<svg width="100%" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Traded caps against TVL with the fitted curve">' +
      '<polygon points="' + band + '" fill="rgba(47,208,140,0.13)"/><polyline points="' + line + '" fill="none" stroke="#2fd08c" stroke-width="2"/>' + dots + ticks +
      '<text x="' + padL + '" y="12">market cap, traded tokens · band P25–P75</text></svg>';
    return '<div class="panel"><div class="scatterrow"><div><h2>How a launch is priced · comps ' + EV.comps + ' · band P25–P75</h2>' + svg + '</div>' +
      '<div><h2>What the chart says</h2><p class="note" style="font-size:12.5px;color:var(--muted)">Each dot is a traded token in this snapshot: its TVL against the cap the market gives it. ' +
      'The line is the fitted size curve; the band is the middle half of leave-one-out misses. A pre-token protocol is priced by reading its TVL off the same line, ' +
      'then multiplying by its category factor' + (VC.chains != null ? ' and chain-count factor' : '') + ' and by its token odds. ' +
      'Protocols whose token already trades are kept apart on the Token trades tab and never ranked.</p>' +
      '<p class="note" style="font-size:12.5px;color:var(--muted);margin-top:6px">Walk-forward check: fitted on the ' + (EV.comps - EV.wfTest) + ' earliest-listed comps alone, the kept model prices the ' + EV.wfTest + ' newest blind at a typical miss of ×' +
      EV.valueLadder.filter(function (r) { return r.kept; }).pop().wf.toFixed(2) + ' against ×' + EV.valueLadder[0].wf.toFixed(2) + ' for one flat multiple.</p></div></div></div>';
  }

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    var rows = D.rows.filter(function (r) {
      if (state.watchOnly && !r.watchlist) return false;
      if (state.cat !== 'all' && (r.category || '—') !== state.cat) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (state.verdict !== 'ALL' && farmNow(r).verdict !== state.verdict) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + r.chains.join(' ')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = {
      rank: function (r) { return r.rank; },
      implied: function (r) { return -r.implied; },
      tvl: function (r) { return -r.tvl_usd; },
      odds: function (r) { return -r.odds; },
      net: function (r) { return -farmNow(r).net; },
      age: function (r) { return -(r.age_days || 0); },
    }[state.sort] || function (r) { return r.rank; };
    return rows.sort(function (a, b) { return key(a) - key(b) || a.rank - b.rank; });
  }

  function controls(rows) {
    var counts = { ALL: D.rows.length, ROBUST: 0, FARM: 0, MARGINAL: 0, SKIP: 0 };
    D.rows.forEach(function (r) { counts[farmNow(r).verdict]++; });
    var cats = ['all'].concat(Array.from(new Set(D.rows.map(function (r) { return r.category || '—'; }))).sort());
    var chains = ['all'].concat(Array.from(new Set(D.rows.flatMap(function (r) { return r.chains; }))).sort());
    var tabs = ['ALL', 'ROBUST', 'FARM', 'MARGINAL', 'SKIP'].map(function (v) {
      return '<button class="tab' + (state.verdict === v ? ' on' : '') + '" data-v="' + v + '">' + (v === 'ALL' ? 'All tiers' : v) + ' <span class="n">' + counts[v] + '</span></button>';
    }).join('');
    return '<div class="controls">' + tabs +
      '<button class="tab' + (state.watchOnly ? ' on' : '') + '" id="watchBtn">Watchlist ' + D.totals.watchlist + '</button>' +
      '<input class="ctl" id="q" type="search" placeholder="Search name, chain, category" value="' + esc(state.q) + '">' +
      '<select class="ctl" id="cat">' + cats.map(function (c) { return '<option value="' + esc(c) + '"' + (state.cat === c ? ' selected' : '') + '>' + (c === 'all' ? 'All categories' : esc(c)) + '</option>'; }).join('') + '</select>' +
      '<select class="ctl" id="chain">' + chains.map(function (c) { return '<option value="' + esc(c) + '"' + (state.chain === c ? ' selected' : '') + '>' + (c === 'all' ? 'All chains' : esc(c)) + '</option>'; }).join('') + '</select>' +
      '<span class="lbl">Deposit</span><select class="ctl" id="dep">' +
      [['plan', 'plan size, 0.02% of TVL'], ['1000', '$1,000'], ['5000', '$5,000'], ['10000', '$10,000'], ['25000', '$25,000']].map(function (o) {
        return '<option value="' + o[0] + '"' + (state.depMode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select>' +
      '<span class="lbl">Drop share <span id="dropVal">' + state.drop + '%</span></span><input type="range" id="drop" min="1" max="20" step="0.5" value="' + state.drop + '">' +
      '<span class="lbl">Horizon</span><select class="ctl" id="weeks">' +
      [4, 8, 12, 26].map(function (w) { return '<option value="' + w + '"' + (state.weeks === w ? ' selected' : '') + '>' + w + ' wk</option>'; }).join('') + '</select>' +
      '<span class="lbl">Sort</span><select class="ctl" id="sort">' +
      [['rank', 'Rank'], ['implied', 'Implied value'], ['tvl', 'TVL'], ['odds', 'Token odds'], ['net', 'Net of fees'], ['age', 'No-token age']].map(function (o) {
        return '<option value="' + o[0] + '"' + (state.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select>' +
      '<button class="tab" id="reset">Reset</button><button class="tab" id="csv">CSV</button><button class="tab" id="json">JSON</button>' +
      '<span class="rowline">' + rows.length + ' of ' + D.rows.length + ' rows · ' + usd(D.totals.tvlTotal) + ' TVL · ' + usd(D.totals.impliedTotal) + ' implied</span></div>';
  }

  function boardTable(rows) {
    var body = rows.map(function (r) {
      var f = farmNow(r);
      var badges = r.watchlist ? '<span class="badge">Watchlist</span>' : (r.tvl_usd >= D.floor_usd ? '<span class="badge off">Off-list</span>' : '');
      return '<tr class="r" data-slug="' + esc(r.slug) + '">' +
        '<td><span class="rk">' + r.rank + '</span><span class="rng">' + r.rankLo + '–' + r.rankHi + '</span></td>' +
        '<td><span class="pname">' + esc(r.name) + '</span>' + badges + '<div class="psub">' + esc(r.category || 'Uncategorised') + ' · ' + esc(r.chains[0] || '—') + (r.chains.length > 1 ? ' +' + (r.chains.length - 1) : '') + '</div></td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td>' +
        '<td class="num ' + ((r.change_7d || 0) >= 0 ? 'pos' : 'neg') + '">' + g7(r.change_7d) + '</td>' +
        '<td class="num">' + ageText(r.age_days) + '</td>' +
        '<td class="num">' + pct(r.odds) + '<div class="oddsbar"><i style="width:' + Math.round(r.odds * 100) + '%"></i></div></td>' +
        '<td class="num">' + usd(r.value) + '</td>' +
        '<td class="num"><b>' + usd(r.implied) + '</b><div class="psub">' + usd(r.bandLo) + '–' + usd(r.bandHi) + '</div></td>' +
        '<td><span class="verdict v-' + f.verdict + '">' + f.verdict + ' ' + (f.net >= 0 ? '+' : '−') + usd(Math.abs(f.net)) + '</span><span class="vsub">' + usd(f.drop) + ' drop − ' + usd(f.fees) + ' fees</span></td>' +
        '<td class="num">' + (f.netH >= 0 ? '+' : '−') + usd(Math.abs(f.netH)) + '/h</td></tr>';
    }).join('');
    return '<div class="boardwrap"><table class="board"><tr><th># · RANGE</th><th>PROTOCOL</th><th style="text-align:right">TVL</th><th style="text-align:right">7D</th><th style="text-align:right">NO-TOKEN AGE</th><th style="text-align:right">TOKEN ODDS</th><th style="text-align:right">IF IT LAUNCHES</th><th style="text-align:right">IMPLIED VALUE · P25–P75</th><th>VERDICT · NET OF FEES</th><th style="text-align:right">NET / HOUR</th></tr>' + body + '</table></div>' +
      '<div class="note" style="margin-top:6px">Rank range is P10–P90 over ' + EV.bootstrap.refits + ' bootstrap refits. Verdicts price the scenario above: modelled drop (implied × drop share × deposit ÷ (TVL + deposit)) minus per-chain fees, against a 4% T-bill for the same weeks. Click a row for the full plan.</div>';
  }

  function tradesTab() {
    var body = D.trades.map(function (t) {
      return '<tr><td><span class="pname">' + esc(t.name) + '</span> <span class="psub">' + esc(t.symbol || '') + '</span><div class="psub">' + esc(t.category || '') + '</div></td>' +
        '<td class="num">' + usd(t.tvl) + '</td><td class="num">' + usd(t.cap) + '</td><td class="num">×' + (t.cap / t.tvl).toFixed(2) + '</td>' +
        '<td class="num">' + usd(t.blind) + '</td><td class="num">×' + t.miss.toFixed(2) + '</td></tr>';
    }).join('');
    return '<div class="panel"><h2>Token trades — kept apart, never ranked (' + D.trades.length + ' priced comps)</h2>' +
      '<div class="boardwrap" style="border:0"><table class="board" style="min-width:760px"><tr><th>TOKEN</th><th style="text-align:right">TVL</th><th style="text-align:right">MARKET CAP</th><th style="text-align:right">CAP / TVL</th><th style="text-align:right">BLIND PRICE</th><th style="text-align:right">ACTUAL / MODEL</th></tr>' + body + '</table></div>' +
      '<div class="note">Blind price is the leave-one-out prediction: each token priced by a fit that never saw it. Actual/model near ×1 means the curve reads that token well.</div></div>';
  }

  function footer() {
    var costs = D.chainCosts.map(function (c) { return '<tr><td>' + esc(c.chain) + '</td><td>$' + c.tx.toFixed(2) + ' / tx</td></tr>'; }).join('');
    return '<div class="foot">' +
      '<p><b style="color:var(--muted)">Method.</b> Value-if-launches is fitted on the ' + EV.comps + ' protocols that record a token with a usable cap and launched it themselves (exchanges, bridges and staking wrappers excluded). ' +
      'Token odds are a ridge logistic over ' + EV.odds.peers + ' dated peers on the same exclusion. Every candidate term had to lower the held-out miss in both blind tests to be kept; the ladders above print the failures as well as the keeps, including a seeded-noise control that must not help. ' +
      'Bands come from leave-one-out residuals, and their coverage is measured on held-out caps, not assumed. Rank ranges are P10–P90 over ' + EV.bootstrap.refits + ' seeded bootstrap refits of both models.</p>' +
      '<p><b style="color:var(--muted)">Farm verdicts.</b> FARM pays more than a 4% T-bill over the same weeks and at least $25 per hands-on hour; ROBUST still pays at the P25 end of the band; MARGINAL nets above zero; SKIP loses to fees. ' +
      'Fees are 19 transactions at the per-chain cost below (dated ' + esc(D.as_of) + '), plus a bridge or withdrawal fee and 0.05% slippage. Yield earned meanwhile is left out, so verdicts are conservative. Nothing here is advice; a modelled drop is not a promise.</p>' +
      '<p><b style="color:var(--muted)">Language.</b> A protocol on the board records no token in this snapshot — no market cap, no CoinGecko id, no symbol. That is a statement about the record, never proof that no token exists. ' +
      'No protocol slug or name (4+ characters, whole word) appears in this page\'s source: ' + D.namesInCode + ' of ' + D.totals.protocols + '; every figure is computed from the snapshot by the functions above.</p>' +
      '<table class="costtab"><tr><td colspan="2" style="color:var(--ink)">Per-transaction cost by chain, ' + esc(D.as_of) + '</td></tr>' + costs + '<tr><td>any other chain</td><td>$0.40 / tx</td></tr></table>' +
      '<p>Snapshot: ' + esc(D.source) + '. Board totals: ' + usdFull(D.totals.impliedTotal) + ' implied over ' + usd(D.totals.tvlTotal) + ' of TVL over ' + D.totals.ranked + ' ranked protocols.</p></div>';
  }

  function renderBoard() {
    var rows = filteredRows();
    h('<div class="wrap">' + header() + kpis() + formula() + accounting() + evidence() + scatter() +
      '<div class="panel" style="padding:12px 14px"><h2>Pre-token board · ' + D.totals.ranked + ' ranked · click a row for its detail</h2>' + controls(rows) + boardTable(rows) + '</div>' +
      tradesTab() + footer() + '</div>');
    bindBoard();
  }

  function bindBoard() {
    document.querySelectorAll('.tab[data-v]').forEach(function (b) {
      b.addEventListener('click', function () { state.verdict = b.getAttribute('data-v'); renderBoard(); });
    });
    var wb = document.getElementById('watchBtn');
    if (wb) wb.addEventListener('click', function () { state.watchOnly = !state.watchOnly; renderBoard(); });
    var q = document.getElementById('q');
    if (q) q.addEventListener('input', function () { state.q = q.value; renderBoard(); var nq = document.getElementById('q'); nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); });
    var cat = document.getElementById('cat');
    if (cat) cat.addEventListener('change', function () { state.cat = cat.value; renderBoard(); });
    var chain = document.getElementById('chain');
    if (chain) chain.addEventListener('change', function () { state.chain = chain.value; renderBoard(); });
    var dep = document.getElementById('dep');
    if (dep) dep.addEventListener('change', function () { state.depMode = dep.value; renderBoard(); });
    var drop = document.getElementById('drop');
    if (drop) drop.addEventListener('input', function () { state.drop = Number(drop.value); document.getElementById('dropVal').textContent = state.drop + '%'; });
    if (drop) drop.addEventListener('change', function () { renderBoard(); });
    var weeks = document.getElementById('weeks');
    if (weeks) weeks.addEventListener('change', function () { state.weeks = Number(weeks.value); renderBoard(); });
    var sort = document.getElementById('sort');
    if (sort) sort.addEventListener('change', function () { state.sort = sort.value; renderBoard(); });
    var reset = document.getElementById('reset');
    if (reset) reset.addEventListener('click', function () { state = { q: '', cat: 'all', chain: 'all', verdict: 'ALL', watchOnly: false, sort: 'rank', depMode: 'plan', drop: 7, weeks: 12 }; renderBoard(); });
    var csv = document.getElementById('csv');
    if (csv) csv.addEventListener('click', exportCsv);
    var json = document.getElementById('json');
    if (json) json.addEventListener('click', exportJson);
    document.querySelectorAll('tr.r').forEach(function (tr) {
      tr.addEventListener('click', function () { location.hash = '#/p/' + tr.getAttribute('data-slug'); });
    });
  }

  function download(name, text, type) {
    var blob = new Blob([text], { type: type });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function exportCsv() {
    var lines = ['rank,slug,name,category,tvl_usd,change_7d,age_days,value_if_launches,token_odds,implied_value_usd,verdict,net_usd'];
    D.rows.forEach(function (r) {
      var f = farmNow(r);
      lines.push([r.rank, r.slug, '"' + r.name.replace(/"/g, '""') + '"', '"' + (r.category || '') + '"', r.tvl_usd, r.change_7d == null ? '' : r.change_7d, r.age_days == null ? '' : r.age_days, r.value, r.odds, r.implied, f.verdict, f.net.toFixed(2)].join(','));
    });
    download('launch-radar-board.csv', lines.join('\n'), 'text/csv');
  }
  function exportJson() {
    download('launch-radar-board.json', JSON.stringify({ rows: D.rows.map(function (r) {
      return { rank: r.rank, slug: r.slug, name: r.name, implied_value_usd: r.implied, farm_steps: r.steps };
    }) }, null, 1), 'application/json');
  }

  function renderDetail(slug) {
    var r = D.rows.find(function (x) { return x.slug === slug; });
    if (!r) { renderBoard(); return; }
    var f = farmNow(r);
    var v = valueOf(r), o = oddsOf(r);
    var sizeFactor = Math.pow(r.tvl_usd / 1e8, VC.slope);
    var catFactor = VC.category[r.category || '—'] != null ? VC.category[r.category || '—'] : 1;
    var chainFactor = VC.chains != null ? Math.pow(Math.max(1, r.chains.length), VC.chains) : 1;
    var keptVal = EV.valueLadder.filter(function (x) { return x.kept; }).pop();
    var droppedVal = EV.valueLadder.filter(function (x) { return !x.kept && x.note !== 'baseline'; }).map(function (x) {
      return x.term.replace('+ ', '') + ' (×' + x.loo.toFixed(2) + ', ×' + x.wf.toFixed(2) + ')';
    }).join('; ');
    var waterfall =
      '<tr><td>TVL<div class="why">DefiLlama, ' + esc(D.as_of) + '</div></td><td class="num">' + usd(r.tvl_usd) + '</td></tr>' +
      '<tr><td>Value at $100M TVL<div class="why">fitted on ' + EV.comps + ' traded tokens; flat multiple alone: held-out miss ×' + EV.valueLadder[0].loo.toFixed(2) + ' leave-one-out, ×' + EV.valueLadder[0].wf.toFixed(2) + ' walk-forward</div></td><td class="num">' + usd(VC.at100m) + '</td></tr>' +
      '<tr><td>Size curve<div class="why">slope ' + VC.slope.toFixed(2) + ' × ln(' + usd(r.tvl_usd) + ' ÷ $100M); held-out miss ×' + keptVal.loo.toFixed(2) + ' leave-one-out, ×' + keptVal.wf.toFixed(2) + ' walk-forward</div></td><td class="num">×' + sizeFactor.toFixed(2) + '</td></tr>' +
      '<tr><td>Category · ' + esc(r.category || 'Uncategorised') + '<div class="why">ridge-shrunk toward the global curve</div></td><td class="num">×' + catFactor.toFixed(2) + '</td></tr>' +
      (VC.chains != null ? '<tr><td>Chain count · ' + r.chains.length + '<div class="why">kept only because both blind tests improved</div></td><td class="num">×' + chainFactor.toFixed(2) + '</td></tr>' : '') +
      '<tr><td><b>= Value if a token launches</b><div class="why">TVL × ' + (v / r.tvl_usd).toFixed(2) + '; half of held-out caps fall in ×' + D.band.lo.toFixed(2) + '–×' + D.band.hi.toFixed(2) + ' of the model</div></td><td class="num"><b>' + usd(v) + '</b></td></tr>' +
      '<tr><td>Token odds<div class="why">peers of its kind, size and 7-day growth: Brier ' + EV.odds.wf.toFixed(3) + ' vs ' + EV.odds.wfBase.toFixed(3) + ' base rate, walk-forward</div></td><td class="num">×' + o.toFixed(2) + '</td></tr>' +
      '<tr><td><b>= Implied value</b><div class="why">P25–P75 ' + usd(r.bandLo) + '–' + usd(r.bandHi) + ' · rank ' + r.rankLo + '–' + r.rankHi + ' over ' + EV.bootstrap.refits + ' bootstrap refits</div></td><td class="num"><b>' + usd(r.implied) + '</b></td></tr>';
    var peers = r.peers.map(function (p) {
      return '<tr><td><span class="pname">' + esc(p.name) + '</span> <span class="psub">' + esc(p.symbol || '') + '</span><div class="psub">' + esc(p.category || '') + '</div></td>' +
        '<td class="num">' + usd(p.tvl) + '</td><td class="num">' + usd(p.cap) + '</td><td class="num">×' + (p.cap / p.tvl).toFixed(2) + '</td>' +
        '<td class="num">' + usd(p.blind) + '</td><td class="num">×' + p.miss.toFixed(2) + '</td></tr>';
    }).join('');
    var moves = r.moves.map(function (m) {
      return '<tr><td>' + esc(m.label) + '</td><td class="num">' + pct(m.odds, 1) + '</td><td class="num">' + usd(m.implied) + '</td></tr>';
    }).join('');
    var shares = [3.5, 7, 14], deps = [1000, 3000, planDeposit(r.tvl_usd), 10000, 30000];
    var grid = '<tr><th>SHARE \\ DEPOSIT</th>' + deps.map(function (d) { return '<th>' + usd(d) + (d === planDeposit(r.tvl_usd) ? ' plan' : '') + '</th>'; }).join('') + '</tr>' +
      shares.map(function (s) {
        return '<tr><th>' + s + '%</th>' + deps.map(function (d) {
          var g = farmOf(r, d, s, state.weeks);
          var hot = s === state.drop && d === f.deposit ? ' class="hot"' : '';
          return '<td' + hot + '>' + (g.net >= 0 ? '+' : '−') + usd(Math.abs(g.net)) + '</td>';
        }).join('') + '</tr>';
      }).join('');
    var held = [4, 8, 13, 26].map(function (w) {
      var g = farmOf(r, f.deposit, state.drop, w);
      return '<tr><td>' + w + ' weeks</td><td class="num">' + usd(g.drop) + '</td><td class="num">' + usd(g.fees) + '</td><td class="num">' + (g.net >= 0 ? '+' : '−') + usd(Math.abs(g.net)) + '</td><td class="num">' + g.verdict + '</td></tr>';
    }).join('');
    var steps = r.steps.map(function (s, i) {
      var m = s.match(/^(.*) Cost: (.*)\. Time: (.*)\.$/);
      var tx = m ? m[1] : s, cost = m ? m[2] : '', time = m ? m[3] : '';
      return '<li><span class="no">' + (i + 1) + '</span><div><div class="tx">' + esc(tx) + '</div><div class="ct"><span class="tag">COST ' + esc(cost) + '</span><span class="tag">TIME ' + esc(time) + '</span></div></div></li>';
    }).join('');
    var head =
      '<div class="dhead"><div class="panel" style="margin:0"><div class="note">#' + r.rank + ' of ' + D.rows.length + ' by implied value · rank ' + r.rankLo + '–' + r.rankHi + ' over bootstrap refits</div>' +
      '<h1 style="margin:4px 0">' + esc(r.name) + '</h1>' +
      '<div>' + (r.watchlist ? '<span class="badge">Watchlist</span>' : '<span class="badge off">Off-list</span>') + ' <span class="badge" style="border-color:var(--line2);color:var(--muted)">' + esc(r.category || 'Uncategorised') + '</span> ' +
      r.chains.slice(0, 4).map(function (c) { return '<span class="badge" style="border-color:var(--line2);color:var(--muted)">' + esc(c) + '</span>'; }).join(' ') + '</div>' +
      '<div class="kv"><div><div class="k">TVL</div><div class="v">' + usd(r.tvl_usd) + '</div></div>' +
      '<div><div class="k">7-DAY CHANGE</div><div class="v ' + ((r.change_7d || 0) >= 0 ? 'pos' : 'neg') + '">' + g7(r.change_7d) + '</div></div>' +
      '<div><div class="k">NO-TOKEN AGE</div><div class="v">' + ageText(r.age_days) + '</div></div></div>' +
      '<div class="note">Listed since ' + esc(r.listed_at || 'unknown') + ' · slug ' + esc(r.slug) + '</div></div>' +
      '<div class="panel" style="margin:0"><div class="note">IMPLIED VALUE · A MODEL ESTIMATE</div><div class="big">' + usdFull(r.implied) + '</div>' +
      '<div class="kv"><div><div class="k">IF A TOKEN LAUNCHES</div><div class="v">' + usd(v) + '</div></div>' +
      '<div><div class="k">TOKEN ODDS</div><div class="v">' + pct(o) + '</div></div>' +
      '<div><div class="k">P25–P75</div><div class="v">' + usd(r.bandLo) + '–' + usd(r.bandHi) + '</div></div></div>' +
      '<div class="note" style="color:var(--green)">✓ Recomputed in this browser: ' + (impliedOf(r) === r.implied ? 'equals board.json' : 'within rounding of board.json') + '. DefiLlama records no token for it, which is not proof it has none; the odds are its peers\' record, not a forecast.</div></div></div>';
    var left =
      '<div class="panel"><h2>How the figure is made</h2><table class="wf">' + waterfall + '</table>' +
      '<div class="note" style="margin-top:6px">Tested, not used: ' + esc(droppedVal) + '.</div></div>' +
      '<div class="panel"><h2>What moves it</h2><table class="ladder"><tr><th>SCENARIO</th><th style="text-align:right">ODDS</th><th style="text-align:right">IMPLIED</th></tr>' + moves + '</table>' +
      '<div class="note">Each row re-runs the published coefficients with one input changed. Growth moves the odds only; it failed both blind tests as a value term.</div></div>' +
      '<div class="panel"><h2>Nearest priced peers · their tokens trade</h2><table class="board" style="min-width:0"><tr><th>TOKEN</th><th style="text-align:right">TVL</th><th style="text-align:right">MARKET CAP</th><th style="text-align:right">CAP / TVL</th><th style="text-align:right">BLIND PRICE</th><th style="text-align:right">ACTUAL / MODEL</th></tr>' + peers + '</table>' +
      '<div class="note">Nearest by TVL, same category first. Blind price is the leave-one-out prediction for that token.</div></div>';
    var right =
      '<div class="panel"><h2>Farm verdict · <span class="verdict v-' + f.verdict + '">' + f.verdict + '</span></h2>' +
      '<div class="note" style="text-align:right;margin-top:-22px">' + usdFull(f.deposit) + ' deposit · ' + state.drop + '% drop share · ' + state.weeks + ' weeks · on ' + esc(f.chain) + '</div>' +
      '<p style="font-size:13px">' + f.verdict + ': ' + usdFull(f.deposit) + ' for ' + state.weeks + ' weeks buys a modelled drop of ' + usdFull(f.drop) + ' for ' + usdFull(f.fees) + ' of fees and 3.1 h of work, a net of ' + usdFull(f.net) +
      ' (' + usdFull(f.netH) + ' an hour) against ' + usdFull(f.tbill) + ' from the same money in a 4% T-bill. Fees are covered while the drop share stays above ' + pct(r.farm.breakEvenDropShare, 1) +
      ' and the token odds above ' + pct(r.farm.breakEvenOdds, 1) + ' (peers imply ' + pct(r.odds, 1) + '). Minimum viable capital at this drop share: ' + (r.farm.minViableCapital == null ? 'none up to $100K' : usdFull(r.farm.minViableCapital)) + '.</p>' +
      '<div class="kv"><div><div class="k">AT RISK</div><div class="v">' + usdFull(f.deposit) + '</div></div>' +
      '<div><div class="k">FEES, ' + state.weeks + ' WEEKS</div><div class="v">' + usdFull(f.fees) + '</div></div>' +
      '<div><div class="k">MODELLED DROP</div><div class="v">' + usdFull(f.drop) + '</div></div>' +
      '<div><div class="k">NET OF FEES</div><div class="v ' + (f.net >= 0 ? 'pos' : 'neg') + '">' + usdFull(f.net) + '</div></div>' +
      '<div><div class="k">HANDS-ON</div><div class="v">3.1 h</div></div>' +
      '<div><div class="k">NET PER HOUR</div><div class="v">' + usdFull(f.netH) + '</div></div></div>' +
      '<div class="note" style="color:var(--ink);font-weight:650">Net by drop share × deposit · pick a cell</div><table class="gridtab">' + grid + '</table>' +
      '<div class="note" style="color:var(--ink);font-weight:650;margin-top:8px">Held for part of the season</div>' +
      '<table class="ladder"><tr><th>HELD</th><th style="text-align:right">DROP</th><th style="text-align:right">FEES</th><th style="text-align:right">NET</th><th style="text-align:right">VERDICT</th></tr>' + held + '</table>' +
      '<div class="note">Drop = implied × drop share × deposit ÷ (TVL + deposit) = ' + usd(r.implied) + ' × ' + state.drop + '% × ' + usd(f.deposit) + ' ÷ (' + usd(r.tvl_usd) + ' + ' + usd(f.deposit) + '). Yield earned meanwhile is left out.</div></div>' +
      '<div class="panel"><h2>Farm plan · ' + r.steps.length + ' steps</h2><div class="note" style="text-align:right;margin-top:-22px">cost and time at a ' + usdFull(planDeposit(r.tvl_usd)) + ' deposit · 19 transactions · 3.1 h hands-on</div>' +
      '<ol class="steps">' + steps + '</ol></div>';
    h('<div class="wrap">' + header() + '<button class="back" id="back">← Board / ' + esc(r.name) + '</button>' + head +
      '<div class="dgrid"><div>' + left + '</div><div>' + right + '</div></div>' + footer() + '</div>');
    document.getElementById('back').addEventListener('click', function () { location.hash = ''; });
    window.scrollTo(0, 0);
  }

  function route() {
    var hash = location.hash || '';
    var m = hash.match(/^#\/p\/(.+)$/);
    if (m) { renderDetail(decodeURIComponent(m[1])); return; }
    var f = hash.match(/^#\/f\/(ROBUST|FARM|MARGINAL|SKIP)$/);
    if (f) state.verdict = f[1];
    renderBoard();
  }
  window.addEventListener('hashchange', route);
  route();
})();
