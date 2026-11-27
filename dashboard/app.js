// Launch Radar v5 dashboard: board, detail view, evidence. No framework, no network.
// Reads window.RADAR from ../data.js (written by main.ts from the same board).
(function () {
  'use strict';
  var R = window.RADAR;
  var root = document.getElementById('board');
  if (!R) { root.textContent = 'No radar data: run main.ts first.'; return; }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(v) {
    var a = Math.abs(v);
    if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(v);
  }
  function money2(v) { return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(2); }
  function pct(v, dp) { return (v * 100).toFixed(dp == null ? 1 : dp) + '%'; }
  function ageText(d) { if (d == null) return 'unknown'; if (d >= 365) return (d / 365.25).toFixed(1) + 'y'; return d + 'd'; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  // --- Recompute the board from the published coefficients (integrity strip) ---
  var VF = R.value.fit, VS = R.value.spec, OF = R.odds.fit;
  function valueOf(row) {
    var logTvl = Math.log10(Math.max(1, row.tvl_usd));
    if (!VS.sizeCurve) return Math.max(1, Math.round(row.tvl_usd * VF.flatMultiple));
    var v = VF.intercept + VF.slope * logTvl;
    VS.terms.forEach(function (t) {
      var x = 0;
      if (t === 'growth') x = clamp(row.change_7d == null ? 0 : row.change_7d, -30, 60) / 100;
      else if (t === 'age') x = Math.log((row.age_days == null ? 365 : row.age_days) + 1);
      else if (t === 'chains') x = Math.log(Math.max(1, row.chains.length));
      v += (VF.termCoefs[t] || 0) * x;
    });
    if (VS.category) v += VF.catLog[row.category || '(none)'] || 0;
    return Math.max(1, Math.round(Math.pow(10, v)));
  }
  function oddsOf(row) {
    var years = row.age_days == null ? OF.medianYears : row.age_days / 365.25;
    var z = OF.intercept;
    OF.features.forEach(function (f) {
      var x = 0;
      if (f === 'age') x = Math.log(years + 0.1);
      else if (f === 'tvl') x = Math.log(Math.max(1, row.tvl_usd) / 1e8);
      else if (f === 'share') x = OF.catShare[row.category || '(none)'] != null ? OF.catShare[row.category || '(none)'] : OF.baseRate;
      else if (f === 'growth') x = clamp(row.change_7d == null ? 0 : row.change_7d, -25, 60) / 100;
      z += (OF.coefs[f] || 0) * x;
    });
    var p = 1 / (1 + Math.exp(-z));
    return Math.round(clamp(p, 0.001, 0.999) * 1e6) / 1e6;
  }
  function fnv1a(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i) & 0xff; h = Math.imul(h, 0x01000193);
      h ^= (text.charCodeAt(i) >> 8) & 0xff; h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function coefString() {
    var cats = Object.keys(VF.catLog).sort().map(function (k) { return k + ':' + VF.catLog[k]; }).join(',');
    var terms = VS.terms.map(function (t) { return t + ':' + (VF.termCoefs[t] || 0); }).join(',');
    var odds = OF.features.map(function (f) { return f + ':' + (OF.coefs[f] || 0); }).join(',');
    return R.model_version + '|flat:' + VF.flatMultiple + '|a:' + VF.intercept + '|b:' + VF.slope + '|terms:' + terms + '|cats:' + cats + '|odds0:' + OF.intercept + '|odds:' + odds + '|base:' + OF.baseRate;
  }
  var recomputed = R.rows.map(function (r) { return Math.max(1, Math.round(valueOf(r) * oddsOf(r))); });
  var matchCount = R.rows.filter(function (r, i) { return recomputed[i] === r.implied_value_usd; }).length;
  var ranksOk = R.rows.every(function (r, i) { return r.rank === i + 1 && (i === 0 || R.rows[i - 1].implied_value_usd >= r.implied_value_usd); });
  var totalOk = R.rows.reduce(function (s, r) { return s + r.implied_value_usd; }, 0) === R.totalImplied;
  var checksumOk = fnv1a(coefString()) === R.checksum;
  var watchOk = R.rows.filter(function (r) { return r.group === 'watchlist'; }).length === R.watchlist_size;
  var A = R.accounting;
  var ledgerOk = A.ranked + A.tokenRecorded + A.out === A.total && A.watchlist + A.early + A.offList === A.ranked;

  // --- Farm verdicts under the reader's assumptions ---
  var state = {
    q: '', cat: '', chain: '', tier: '', group: '',
    sortKey: 'rank', sortDir: 1,
    deposit: R.farmDefaults.deposit_usd, share: R.farmDefaults.drop_share, weeks: R.farmDefaults.horizon_weeks,
    selected: null
  };
  function verdictOf(row, deposit, share, weeks) {
    var drop = row.implied_value_usd * share * (deposit / (row.tvl_usd + deposit));
    var fees = row.plan.fixedFees + row.plan.weeklyGas * weeks;
    var net = drop - fees;
    var tbill = deposit * R.farmDefaults.tbill_rate * (weeks / 52);
    var hours = (row.plan.fixedMin + row.plan.weeklyMin * weeks) / 60;
    var nph = hours > 0 ? net / hours : 0;
    var tier = net > tbill && nph >= R.farmDefaults.farm_net_per_hour ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP';
    return { tier: tier, drop: drop, fees: fees, net: net, tbill: tbill, hours: hours, nph: nph };
  }

  // --- Static sections: header, KPIs, integrity, accounting, evidence ---
  function missX(m) { return 'x' + Math.pow(10, m).toFixed(2); }
  function evidenceTable(rows, kind) {
    var head = kind === 'value'
      ? '<tr><th class="l">Value term (tested in order)</th><th>Leave-one-out miss</th><th>Walk-forward miss</th><th class="l">Verdict</th></tr>'
      : '<tr><th class="l">Odds feature (tested in order)</th><th>Ten-fold Brier</th><th>Walk-forward Brier</th><th class="l">Verdict</th></tr>';
    var body = rows.map(function (e) {
      var a = kind === 'value' ? missX(e.looMiss) : e.tenFold.toFixed(3);
      var b = kind === 'value' ? missX(e.wfMiss) : e.walkForward.toFixed(3);
      return '<tr><td class="l">' + esc(e.label) + '</td><td>' + a + '</td><td>' + b + '</td><td class="l ' + (e.kept ? 'ok' : 'warn') + '">' + esc(e.note) + '</td></tr>';
    }).join('');
    return '<table>' + head + body + '</table>';
  }

  var keptTerms = R.value.evidence.filter(function (e) { return e.kept && e.term !== 'flat'; }).length + R.odds.evidence.filter(function (e) { return e.kept && e.feature !== 'base'; }).length;
  var testedTerms = (R.value.evidence.length - 1) + (R.odds.evidence.length - 1);

  function headerHtml() {
    var kpis = [
      ['Walk-forward miss (value)', 'x' + R.value.wfFactor, R.value.wfTestN + ' newer tokens predicted from older'],
      ['Range honesty (P25-P75)', pct(R.bands.wfCov50, 0) + ' covered', 'P10-P90 covers ' + pct(R.bands.wfCov80, 0) + ' walk-forward'],
      ['Odds Brier vs base', R.odds.walkForward.toFixed(3) + ' vs ' + R.odds.walkForwardBase.toFixed(3), 'walk-forward, ' + R.odds.wfTestN + ' peers'],
      ['Terms survived', keptTerms + ' of ' + testedTerms, 'each passed two held-out tests'],
      ['Worth farming', String(R.worthFarming), 'FARM tier at default assumptions'],
      ['Watchlist covered', R.watchlist_size + ' / ' + R.watchlist_size, R.board_size + ' ranked rows in all']
    ].map(function (k) { return '<div class="kpi"><b>' + esc(k[1]) + '</b><span>' + esc(k[0]) + '</span><div class="small">' + esc(k[2]) + '</div></div>'; }).join('');

    var integ = '<b>Integrity strip.</b> This page recomputes the board from the published coefficients: ' +
      '<span class="' + (matchCount === R.rows.length ? 'ok' : 'fail') + '">' + matchCount + ' of ' + R.rows.length + ' rows match board.json</span>; ' +
      '<span class="' + (ranksOk ? 'ok' : 'fail') + '">ranks 1-' + R.rows.length + ' in order, values never rise</span>; ' +
      '<span class="' + (totalOk ? 'ok' : 'fail') + '">totals equal</span>; ' +
      '<span class="' + (checksumOk ? 'ok' : 'fail') + '">model checksum ' + esc(R.checksum) + (checksumOk ? ' verified' : ' MISMATCH') + '</span>; ' +
      '<span class="' + (watchOk ? 'ok' : 'fail') + '">watchlist ' + R.watchlist_size + '/' + R.watchlist_size + ' ranked</span>; ' +
      '<span class="' + (ledgerOk ? 'ok' : 'fail') + '">ledger ' + A.total + ' of ' + A.total + '</span>.';

    var acct = '<b>Protocol accounting (' + A.total + ').</b> Ranked pre-token: <b>' + A.ranked + '</b> (' + A.watchlist + ' watchlist + ' + A.early + ' early below the ' + money(R.floor_usd) + ' floor + ' + A.offList + ' off-list above it). ' +
      'Token recorded: <b>' + A.tokenRecorded + '</b> (' + A.pricedComp + ' priced comps that teach the value curve + ' + A.noUsableCap + ' with no usable cap). ' +
      'Out: <b>' + A.out + '</b> (bridge ' + A.outBridge + ', liquid staking ' + A.outLiquidStaking + ', exchange ' + A.outExchange + ', versioned/wrapped ' + A.outVersioned + '). Every protocol sits in exactly one group.';

    return '<h1>' + esc(R.title) + '</h1>' +
      '<p>Snapshot as of ' + esc(R.as_of) + ' · ' + esc(R.source) + ' · model <code>' + esc(R.model_version) + '</code>. ' +
      'Implied value = value-if-it-launches x token odds. Odds are the peers\' record, not a forecast: the share of similar dated protocols that record a token. ' +
      'A protocol here records no token in the snapshot; that is not proof it has none.</p>' +
      '<div class="kpis">' + kpis + '</div>' +
      '<div class="strip">' + integ + '</div>' +
      '<div class="strip">' + acct + '</div>';
  }

  function evidenceHtml() {
    var signs = R.signHolds.map(function (s) { return esc(s.label) + ' ' + s.pct + '%'; }).join(' · ');
    return '<h2>Out-of-sample evidence</h2>' +
      '<p>Every term was tested twice before it could stay: leave-one-out over the ' + R.value.pricedN + ' priced tokens, and walk-forward (fit the older-listed half, predict the newer half). ' +
      'Miss is the median |log10(actual/predicted)|, shown as a x-factor. Odds terms faced ten-fold and walk-forward Brier scores against the base rate over ' + R.odds.peersN + ' dated peers. ' +
      'Final value model: leave-one-out ' + missX(R.value.looMiss) + ', walk-forward ' + missX(R.value.wfMiss) + '. Final odds: ten-fold Brier ' + R.odds.tenFold.toFixed(3) + ' (base ' + R.odds.tenFoldBase.toFixed(3) + '), walk-forward ' + R.odds.walkForward.toFixed(3) + ' (base ' + R.odds.walkForwardBase.toFixed(3) + ').</p>' +
      '<div class="grid2"><div class="card"><h3>Value terms</h3>' + evidenceTable(R.value.evidence, 'value') + '</div>' +
      '<div class="card"><h3>Token-odds features</h3>' + evidenceTable(R.odds.evidence, 'odds') + '</div></div>' +
      '<p>Range honesty: the P25-P75 and P10-P90 bands come from leave-one-out residual quantiles. Measured on walk-forward predictions they cover ' + pct(R.bands.wfCov50, 0) + ' and ' + pct(R.bands.wfCov80, 0) + ' of actual caps (leave-one-out coverage ' + pct(R.bands.looCov50, 0) + ' / ' + pct(R.bands.looCov80, 0) + '). A band that covers more than its name says is wide; one that covers less is overconfident. Both numbers are printed so the reader can tell.</p>' +
      '<p>Bootstrap: ' + R.bootReps + ' seeded refits over resampled priced tokens and peers give each row its rank range. Sign holds across refits: ' + signs + '.</p>' +
      '<p>Farm verdict rule, stated once: modelled drop = implied x drop share x deposit/(TVL+deposit); fees = plan gas; net = drop - fees. FARM when net beats T-bills at 4% for the horizon and net per hands-on hour is at least $25; MARGINAL when net is positive; SKIP otherwise. ' + esc(R.gasNote) + '</p>';
  }

  // --- Board ---
  var cats = Array.from(new Set(R.rows.map(function (r) { return r.category || '(none)'; }))).sort();
  var chains = Array.from(new Set(R.rows.flatMap(function (r) { return r.chains; }))).sort();
  function controlsHtml() {
    var catOpts = '<option value="">All categories</option>' + cats.map(function (c) { return '<option' + (state.cat === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('');
    var chOpts = '<option value="">All chains</option>' + chains.map(function (c) { return '<option' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('');
    return '<div class="controls">' +
      '<label>Search<input id="f-q" type="search" value="' + esc(state.q) + '" placeholder="name or slug"></label>' +
      '<label>Category<select id="f-cat">' + catOpts + '</select></label>' +
      '<label>Chain<select id="f-chain">' + chOpts + '</select></label>' +
      '<label>Tier<select id="f-tier"><option value="">All tiers</option>' + ['FARM', 'MARGINAL', 'SKIP'].map(function (t) { return '<option' + (state.tier === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select></label>' +
      '<label>Group<select id="f-group"><option value="">All groups</option>' + ['watchlist', 'early', 'off-list'].map(function (g) { return '<option' + (state.group === g ? ' selected' : '') + '>' + g + '</option>'; }).join('') + '</select></label>' +
      '<label>Deposit <span class="val">' + money(state.deposit) + '</span><input id="f-dep" type="range" min="1000" max="100000" step="1000" value="' + state.deposit + '"></label>' +
      '<label>Drop share <span class="val">' + pct(state.share, 0) + '</span><input id="f-share" type="range" min="1" max="25" step="1" value="' + Math.round(state.share * 100) + '"></label>' +
      '<label>Horizon <span class="val">' + state.weeks + ' weeks</span><input id="f-weeks" type="range" min="4" max="26" step="1" value="' + state.weeks + '"></label>' +
      '<button id="f-reset" type="button">Reset</button></div>';
  }

  function visibleRows() {
    var q = state.q.trim().toLowerCase();
    var rows = R.rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      if (state.cat && (r.category || '(none)') !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.group && r.group !== state.group) return false;
      if (state.tier && verdictOf(r, state.deposit, state.share, state.weeks).tier !== state.tier) return false;
      return true;
    });
    var key = state.sortKey, dir = state.sortDir;
    rows.sort(function (a, b) {
      var va, vb;
      if (key === 'verdict') { va = verdictOf(a, state.deposit, state.share, state.weeks).net; vb = verdictOf(b, state.deposit, state.share, state.weeks).net; }
      else if (key === 'nph') { va = verdictOf(a, state.deposit, state.share, state.weeks).nph; vb = verdictOf(b, state.deposit, state.share, state.weeks).nph; }
      else if (key === 'name') { va = a.name; vb = b.name; }
      else { va = a[key]; vb = b[key]; }
      if (va == null) va = -Infinity; if (vb == null) vb = -Infinity;
      var c = va < vb ? -1 : va > vb ? 1 : 0;
      return c * dir || (a.rank - b.rank);
    });
    return rows;
  }

  function boardHtml() {
    var rows = visibleRows();
    var cols = [
      ['rank', 'Rank'], ['name', 'Protocol'], ['tvl_usd', 'TVL'], ['change_7d', '7D'], ['age_days', 'No-token age'],
      ['token_odds', 'Token odds'], ['value_if_launches_usd', 'If it launches'], ['implied_value_usd', 'Implied'],
      ['band_p25_usd', 'P25-P75'], ['verdict', 'Verdict (drop - fees)'], ['nph', 'Net/hour']
    ];
    var head = '<tr>' + cols.map(function (c) {
      var arrow = state.sortKey === c[0] ? (state.sortDir > 0 ? ' ^' : ' v') : '';
      return '<th data-sort="' + c[0] + '"' + (c[0] === 'name' ? ' class="l"' : '') + '>' + c[1] + arrow + '</th>';
    }).join('') + '</tr>';
    var body = rows.map(function (r) {
      var v = verdictOf(r, state.deposit, state.share, state.weeks);
      var gtag = r.group === 'watchlist' ? '<span class="tag w">watchlist</span>' : r.group === 'early' ? '<span class="tag e">early</span>' : '<span class="tag o">off-list</span>';
      var ch = r.change_7d == null ? 'n/a' : (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%';
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.selected === r.slug ? ' class="sel"' : '') + '>' +
        '<td>#' + r.rank + ' <span class="small">(' + r.rank_lo + '-' + r.rank_hi + ')</span></td>' +
        '<td class="l"><b>' + esc(r.name) + '</b> ' + gtag + '<br><span class="small">' + esc(r.category || '') + ' · ' + esc(r.chains.slice(0, 2).join(', ')) + '</span></td>' +
        '<td>' + money(r.tvl_usd) + '</td><td>' + ch + '</td><td>' + ageText(r.age_days) + '</td>' +
        '<td><span class="oddsbar"><i style="width:' + Math.round(r.token_odds * 100) + '%"></i></span>' + pct(r.token_odds, 0) + '</td>' +
        '<td>' + money(r.value_if_launches_usd) + '</td><td><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td class="small">' + money(r.band_p25_usd) + ' - ' + money(r.band_p75_usd) + '</td>' +
        '<td><span class="tier ' + v.tier + '">' + v.tier + '</span> <span class="small">' + money2(v.drop) + ' - ' + money2(v.fees) + '</span></td>' +
        '<td class="' + (v.nph >= 0 ? 'pos' : 'neg') + '">' + money2(v.nph) + '</td></tr>';
    }).join('');
    return '<h2>Board (' + rows.length + ' of ' + R.rows.length + ' shown)</h2>' + controlsHtml() +
      '<table id="board-table">' + head + body + '</table>' +
      '<p class="small">Rank range is the min-max rank across ' + R.bootReps + ' bootstrap refits. Click a row for its detail view. Verdicts recompute live from the deposit, drop-share and horizon sliders.</p>';
  }

  // --- Detail view ---
  function detailHtml(row) {
    var v = verdictOf(row, state.deposit, state.share, state.weeks);
    var wf = row.waterfall.map(function (s) {
      return '<tr><td class="l">' + esc(s.label) + '</td><td>' + money(s.value) + '</td><td>' + esc(s.miss || '') + '</td></tr>';
    }).join('');
    var peers = row.peers.map(function (p) {
      return '<tr><td class="l">' + esc(p.name) + '<br><span class="small">' + esc(p.category) + '</span></td><td>' + money(p.tvl_usd) + '</td><td>' + money(p.mcap_usd) + '</td><td>x' + p.capTvl + '</td><td>' + (p.looRatio ? 'x' + p.looRatio : 'n/a') + '</td></tr>';
    }).join('');
    var shares = [0.02, 0.05, 0.07, 0.1, 0.15];
    var sizes = [1000, 5000, 10000, 25000, 50000];
    var sensHead = '<tr><th class="l">Net $ by drop share \\ deposit</th>' + sizes.map(function (s) { return '<th>' + money(s) + '</th>'; }).join('') + '</tr>';
    var sensBody = shares.map(function (sh) {
      return '<tr><td class="l">' + pct(sh, 0) + '</td>' + sizes.map(function (sz) {
        var vv = verdictOf(row, sz, sh, state.weeks);
        return '<td class="' + (vv.net >= 0 ? 'pos' : 'neg') + '">' + money2(vv.net) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    var beShare = row.implied_value_usd > 0 ? (v.fees / (row.implied_value_usd * (state.deposit / (row.tvl_usd + state.deposit)))) : 0;
    var steps = row.plan.steps.map(function (s) {
      return '<li>' + esc(s.text) + '.<br><span class="ct">Cost: ' + esc(s.cost) + '. Time: ' + esc(s.time) + '.</span></li>';
    }).join('');
    var gtag = row.group === 'watchlist' ? 'watchlist' : row.group === 'early' ? 'early (below the floor)' : 'off-list (above the floor, not on the watchlist)';
    return '<div class="detail card"><button class="close" id="d-close" type="button">Close</button>' +
      '<h2 style="margin-top:0">#' + row.rank + ' ' + esc(row.name) + ' <span class="small">(rank ' + row.rank_lo + '-' + row.rank_hi + ' across refits)</span></h2>' +
      '<p>' + esc(row.category || '') + ' · ' + esc(row.chains.join(', ')) + ' · ' + gtag + ' · records no token for ' + ageText(row.age_days) + ' (listed ' + esc(row.listed_at || 'unknown') + ').</p>' +
      '<div class="grid2"><div><h3>How the figure is made</h3><table class="wf"><tr><th class="l">Step</th><th>Value</th><th>Held-out miss</th></tr>' + wf + '</table>' +
      '<p class="small">Implied band: P25-P75 ' + money(row.band_p25_usd) + ' - ' + money(row.band_p75_usd) + '; P10-P90 ' + money(row.band_p10_usd) + ' - ' + money(row.band_p90_usd) + '. Bands carry the value model\'s held-out error; odds are held fixed.</p>' +
      '<h3>Nearest priced peers (real caps)</h3><table><tr><th class="l">Protocol</th><th>TVL</th><th>Cap</th><th>Cap/TVL</th><th>Actual/model (held-out)</th></tr>' + peers + '</table></div>' +
      '<div><h3>Farm verdict at your assumptions</h3>' +
      '<p>Deposit ' + money(state.deposit) + ', drop share ' + pct(state.share, 0) + ', horizon ' + state.weeks + ' weeks: modelled drop <b>' + money2(v.drop) + '</b> - fees <b>' + money2(v.fees) + '</b> = net <b class="' + (v.net >= 0 ? 'pos' : 'neg') + '">' + money2(v.net) + '</b> over ' + v.hours.toFixed(1) + ' hands-on hours = <b>' + money2(v.nph) + '/hour</b>. T-bill benchmark for the same deposit and horizon: ' + money2(v.tbill) + '. Verdict: <span class="tier ' + v.tier + '">' + v.tier + '</span>.</p>' +
      '<p class="small">Break-even: fees are covered while the drop share stays above ' + pct(beShare, 1) + ' at this deposit (odds and value held fixed). The exit rule in the plan withdraws if TVL falls sharply in a week.</p>' +
      '<table class="sens">' + sensHead + sensBody + '</table>' +
      '<h3>Farm plan (' + row.plan.steps.length + ' steps)</h3><ol class="steps">' + steps + '</ol></div></div></div>';
  }

  function render() {
    var html = headerHtml() + boardHtml();
    if (state.selected) {
      var row = R.rows.find(function (r) { return r.slug === state.selected; });
      if (row) html += detailHtml(row);
    }
    html += evidenceHtml();
    html += '<footer>Launch Radar v5 · snapshot ' + esc(R.as_of) + ' · implied values are this entry\'s claim from the snapshot\'s own figures, not a prediction that a token will launch. Odds describe dated peers that record a token.</footer>';
    root.innerHTML = html;
    root.setAttribute('aria-busy', 'false');
    bind();
  }

  function bind() {
    var q = document.getElementById('f-q');
    if (q) q.addEventListener('input', function () { state.q = q.value; render(); var n = document.getElementById('f-q'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
    [['f-cat', 'cat'], ['f-chain', 'chain'], ['f-tier', 'tier'], ['f-group', 'group']].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) el.addEventListener('change', function () { state[pair[1]] = el.value; render(); });
    });
    var dep = document.getElementById('f-dep');
    if (dep) dep.addEventListener('input', function () { state.deposit = Number(dep.value); render(); });
    var sh = document.getElementById('f-share');
    if (sh) sh.addEventListener('input', function () { state.share = Number(sh.value) / 100; render(); });
    var wk = document.getElementById('f-weeks');
    if (wk) wk.addEventListener('input', function () { state.weeks = Number(wk.value); render(); });
    var rst = document.getElementById('f-reset');
    if (rst) rst.addEventListener('click', function () {
      state.q = ''; state.cat = ''; state.chain = ''; state.tier = ''; state.group = '';
      state.deposit = R.farmDefaults.deposit_usd; state.share = R.farmDefaults.drop_share; state.weeks = R.farmDefaults.horizon_weeks;
      state.sortKey = 'rank'; state.sortDir = 1; render();
    });
    document.querySelectorAll('th[data-sort]').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-sort');
        if (state.sortKey === k) state.sortDir = -state.sortDir; else { state.sortKey = k; state.sortDir = k === 'rank' || k === 'name' ? 1 : -1; }
        render();
      });
    });
    document.querySelectorAll('tr[data-slug]').forEach(function (tr) {
      tr.addEventListener('click', function () {
        var slug = tr.getAttribute('data-slug');
        state.selected = state.selected === slug ? null : slug;
        render();
        var d = document.querySelector('.detail');
        if (d) d.scrollIntoView({ block: 'start' });
      });
    });
    var close = document.getElementById('d-close');
    if (close) close.addEventListener('click', function () { state.selected = null; render(); });
  }

  // Deep-link helpers for screenshots: ?detail=<slug> and ?tier=FARM etc.
  var params = new URLSearchParams(location.search);
  if (params.get('detail')) state.selected = params.get('detail');
  if (params.get('tier')) state.tier = params.get('tier');
  if (params.get('group')) state.group = params.get('group');
  if (params.get('cat')) state.cat = params.get('cat');
  if (params.get('q')) state.q = params.get('q');
  render();
})();
