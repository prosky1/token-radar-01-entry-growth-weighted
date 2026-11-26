// The radar's pricing model: growth-weighted TVL.
//
// One sealed snapshot in, one ranked board out. The board ranks every protocol that records no
// token (the snapshot's 40-slug watchlist included, the floor never the ceiling) and keeps the
// protocols whose token already trades apart, at the market's own value.
//
// Implied value is priced off the snapshot's own priced tokens, in four steps:
//
//   1. Size curve. log10(mcap) = a + b * log10(TVL), least squares over the priced tokens that
//      are launches of their own (wrapped, staked, bridged and exchange tokens left out: their
//      caps price someone else's token). The fit is recomputed from the snapshot on every run.
//   2. Category factor. Each category shifts the curve by the median residual of its priced
//      tokens, shrunk toward 1 by n / (n + 5) so one token cannot bend a category.
//   3. Growth-weighted TVL. The board prices where a protocol's TVL is heading, not where it
//      sits: TVL_eff = TVL * (1 + 0.5 * clamp(change_7d, -25, +60) / 100) ^ 13, one quarter at
//      half the snapshot's own seven-day pace. The pace is halved because the priced tokens say
//      spikes mean-revert (their residual correlation with growth is negative); the clamp keeps
//      one wild week from pricing a launch. A mid-size protocol compounding at +30% a week is
//      priced on roughly six times its TVL: that is the hidden-gem term.
//   4. Maturity. 0.8 rising to 1.0 over the first year listed: a protocol that has run a year
//      with no token gets full credit, a new one keeps 80%, so youth is discounted lightly and
//      never buried under the growth term.
//
//   implied = round(10 ^ (a + b * log10(TVL_eff)) * category * maturity)
//
// The static value (the same formula on today's TVL) is carried beside it, so the momentum
// lift of every row is stated, not hidden. Backtest figures for each step, on the priced set,
// are computed here and shown in the dashboard's Method tab.

/** One protocol record: the ten fields the sealed snapshot carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's constants, stated in the dashboard's Method tab. */
export const MODEL = {
  shrink_k: 5,
  growth_clamp_lo: -25,
  growth_clamp_hi: 60,
  growth_damping: 0.5,
  horizon_weeks: 13,
  projection_min: 0.2,
  projection_max: 20,
  maturity_floor: 0.8,
  maturity_days: 365,
  unknown_age_days: 182,
} as const;

/** The model's version label, named in the dashboard. */
export const MODEL_VERSION = 'growth-weighted-tvl/1';

/** Categories whose priced tokens price someone else's token: left out of the fit. */
const WRAPPED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** DefiLlama's version marker: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** The watchlist rule's other two name tests: an exchange prefix, or a wrapped/staked word. */
const EXCHANGE_NAME = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

const DAY_MS = 86_400_000;
const log10 = Math.log10;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const percentile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  const at = clamp(q, 0, 1) * (s.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return lo === hi ? s[lo]! : s[lo]! + (s[hi]! - s[lo]!) * (at - lo);
};

/** Whole days from `listedAt` to `asOf`; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether the board may rank a protocol: a launch of its own, by the same wrapped-product rule
 * the snapshot's watchlist uses, minus the TVL floor. A wrapped, staked or bridged product of a
 * token that already trades (WBTC, Binance staked ETH, USDT0) is not a launch, and neither is a
 * versioned pool of another protocol or an exchange-prefixed name. */
export function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    !WRAPPED_CATEGORIES.has(p.category ?? '') &&
    !EXCHANGE_NAME.test(p.name) &&
    !WRAPPED_WORD.test(p.name) &&
    !VERSIONED.test(p.name)
  );
}

/** Whether a priced token belongs in the fit: a launch of its own, not a wrapped product. */
function inFitSet(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !WRAPPED_CATEGORIES.has(p.category ?? '');
}

/** The fitted pricing engine: curve, category log-factors, and the middle-50% band. */
export interface PricingFit {
  a: number;
  b: number;
  fit_size: number;
  category_log: Record<string, number>;
  category_n: Record<string, number>;
  band_lo: number;
  band_hi: number;
}

/** Least squares for log10(mcap) = a + b * log10(TVL) over `train`, with shrunk category medians. */
function fitPricing(train: SnapshotProtocol[]): PricingFit {
  const xs = train.map((p) => log10(p.tvl_usd));
  const ys = train.map((p) => log10(p.mcap_usd!));
  const n = xs.length;
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  const b = sxy / sxx;
  const a = my - b * mx;
  const residuals = new Map<string, number[]>();
  train.forEach((p, i) => {
    const c = p.category ?? '(none)';
    const list = residuals.get(c) ?? [];
    list.push(ys[i]! - (a + b * xs[i]!));
    residuals.set(c, list);
  });
  const category_log: Record<string, number> = {};
  const category_n: Record<string, number> = {};
  for (const [c, list] of residuals) {
    category_log[c] = (median(list) * list.length) / (list.length + MODEL.shrink_k);
    category_n[c] = list.length;
  }
  const fit: PricingFit = { a, b, fit_size: n, category_log, category_n, band_lo: 1, band_hi: 1 };
  const fullResiduals = train.map((p) => log10(p.mcap_usd!) - log10(staticValue(p, fit, ageDaysOf(p))));
  fit.band_lo = round4(10 ** percentile(fullResiduals, 0.25));
  fit.band_hi = round4(10 ** percentile(fullResiduals, 0.75));
  return fit;
}

function ageDaysOf(p: SnapshotProtocol): number | null {
  return ageDays(SNAPSHOT_AS_OF, p.listed_at);
}

// Set once per buildRadar call so helpers need no as-of threading; the program is single-run.
let SNAPSHOT_AS_OF = '2026-01-01';

/** The maturity multiplier: 0.8 at listing, 1.0 after a year; unknown age counts as half a year. */
export function maturityOf(age: number | null): number {
  const days = age ?? MODEL.unknown_age_days;
  return MODEL.maturity_floor + (Math.min(Math.max(days, 0), MODEL.maturity_days) / MODEL.maturity_days) * (1 - MODEL.maturity_floor);
}

/** The growth projection: one quarter of TVL at half the clamped seven-day pace. */
export function growthWeightedTvl(tvl: number, change7d: number | null): { tvl_eff: number; pace: number; projection: number } {
  const g = clamp(change7d ?? 0, MODEL.growth_clamp_lo, MODEL.growth_clamp_hi);
  const pace = 1 + (MODEL.growth_damping * g) / 100;
  const projection = clamp(pace ** MODEL.horizon_weeks, MODEL.projection_min, MODEL.projection_max);
  return { tvl_eff: tvl * projection, pace, projection };
}

/** The curve's price for a TVL, before category and maturity. */
function curveValue(tvl: number, fit: PricingFit): number {
  return 10 ** (fit.a + fit.b * log10(Math.max(tvl, 1)));
}

/** A protocol's category multiplier; 1 when its category has no priced comparable. */
function categoryFactor(p: SnapshotProtocol, fit: PricingFit): number {
  return 10 ** (fit.category_log[p.category ?? '(none)'] ?? 0);
}

/** The static value: the curve on today's TVL, with category and maturity. */
export function staticValue(p: SnapshotProtocol, fit: PricingFit, age: number | null): number {
  return Math.max(1, Math.round(curveValue(p.tvl_usd, fit) * categoryFactor(p, fit) * maturityOf(age)));
}

/** The board's implied value: the curve on growth-weighted TVL, with category and maturity. */
export function impliedValue(p: SnapshotProtocol, fit: PricingFit, age: number | null): number {
  const { tvl_eff } = growthWeightedTvl(p.tvl_usd, p.change_7d);
  return Math.max(1, Math.round(curveValue(tvl_eff, fit) * categoryFactor(p, fit) * maturityOf(age)));
}

/** Backtest metrics of log-space predictions against actual log10 market caps. */
export interface Backtest {
  r2: number;
  within2: number;
  within3: number;
  median_abs_log: number;
}

function backtestOf(preds: number[], actuals: number[]): Backtest {
  const n = preds.length;
  const mean = actuals.reduce((s, y) => s + y, 0) / n;
  let ssRes = 0;
  let ssTot = 0;
  let w2 = 0;
  let w3 = 0;
  const errs: number[] = [];
  for (let i = 0; i < n; i++) {
    const e = preds[i]! - actuals[i]!;
    ssRes += e * e;
    ssTot += (actuals[i]! - mean) ** 2;
    errs.push(Math.abs(e));
    if (Math.abs(e) <= log10(2)) w2++;
    if (Math.abs(e) <= log10(3)) w3++;
  }
  return { r2: round4(1 - ssRes / ssTot), within2: round4(w2 / n), within3: round4(w3 / n), median_abs_log: round4(median(errs)) };
}

/** The four model stages' backtests on the fit set, plus a split-half of the full stack. */
export interface MethodStats {
  fit_size: number;
  curve_a: number;
  curve_b: number;
  band_lo: number;
  band_hi: number;
  stages: { name: string; metrics: Backtest }[];
  split_half: Backtest;
  growth_residual_corr: number;
}

function methodStats(fitSet: SnapshotProtocol[], fit: PricingFit): MethodStats {
  const actuals = fitSet.map((p) => log10(p.mcap_usd!));
  const stages: { name: string; metrics: Backtest }[] = [];
  const stagePreds: Record<string, number[]> = {
    'Size curve only': fitSet.map((p) => fit.a + fit.b * log10(p.tvl_usd)),
    '+ category factor': fitSet.map((p) => fit.a + fit.b * log10(p.tvl_usd) + (fit.category_log[p.category ?? '(none)'] ?? 0)),
    '+ growth-weighted TVL': fitSet.map((p) => log10(impliedValue(p, fit, ageDaysOf(p)) / maturityOf(ageDaysOf(p)))),
    'Full model (+ maturity)': fitSet.map((p) => log10(impliedValue(p, fit, ageDaysOf(p)))),
  };
  for (const [name, preds] of Object.entries(stagePreds)) stages.push({ name, metrics: backtestOf(preds, actuals) });

  // Split-half by slug parity: fit each half, score the other, average the two metric sets.
  const sorted = [...fitSet].sort((x, y) => (x.slug < y.slug ? -1 : 1));
  const halves = [sorted.filter((_, i) => i % 2 === 0), sorted.filter((_, i) => i % 2 === 1)];
  const halfMetrics = halves.map((test, h) => {
    const f = fitPricing(halves[1 - h]!);
    return backtestOf(test.map((p) => log10(impliedValue(p, f, ageDaysOf(p)))), test.map((p) => log10(p.mcap_usd!)));
  });
  const split_half: Backtest = {
    r2: round4((halfMetrics[0]!.r2 + halfMetrics[1]!.r2) / 2),
    within2: round4((halfMetrics[0]!.within2 + halfMetrics[1]!.within2) / 2),
    within3: round4((halfMetrics[0]!.within3 + halfMetrics[1]!.within3) / 2),
    median_abs_log: round4((halfMetrics[0]!.median_abs_log + halfMetrics[1]!.median_abs_log) / 2),
  };

  // Why the pace is halved: growth's correlation with the curve+category residual.
  const resid = fitSet.map((p, i) => actuals[i]! - stagePreds['+ category factor']![i]!);
  const growth = fitSet.map((p) => p.change_7d ?? 0);
  const mr = resid.reduce((s, x) => s + x, 0) / resid.length;
  const mg = growth.reduce((s, x) => s + x, 0) / growth.length;
  let num = 0;
  let dr = 0;
  let dg = 0;
  resid.forEach((r, i) => {
    num += (r - mr) * (growth[i]! - mg);
    dr += (r - mr) ** 2;
    dg += (growth[i]! - mg) ** 2;
  });
  return {
    fit_size: fit.fit_size,
    curve_a: round4(fit.a),
    curve_b: round4(fit.b),
    band_lo: fit.band_lo,
    band_hi: fit.band_hi,
    stages,
    split_half,
    growth_residual_corr: round4(num / Math.sqrt(dr * dg)),
  };
}

// ---------------------------------------------------------------- farm plans

/** Typical gas for one interaction, by chain, in whole US dollars (estimates, stated as such). */
const GAS_USD: Record<string, number> = {
  Ethereum: 6, Base: 0.25, Arbitrum: 0.3, Optimism: 0.25, Polygon: 0.04, Solana: 0.02,
  BSC: 0.25, Avalanche: 0.15, Tron: 1.2, 'Hyperliquid L1': 0.1, Ink: 0.15, Linea: 0.2,
  Scroll: 0.2, 'zkSync Era': 0.2, Mantle: 0.1, Blast: 0.2, Sei: 0.05, Sui: 0.05, Aptos: 0.05,
  Near: 0.05, Bitcoin: 3, Berachain: 0.1, Monad: 0.05, Corn: 0.1, Arc: 0.1, 'Robinhood Chain': 0.1,
};
const GAS_DEFAULT = 1.5;
const gasOf = (chain: string): number => GAS_USD[chain] ?? GAS_DEFAULT;
const money = (n: number): string => (n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2).replace(/\.?0+$/, '')}`);

/** Capital for one farm position, from the protocol's own TVL. */
function capitalFor(tvl: number): number {
  if (tvl >= 5_000_000_000) return 500;
  if (tvl >= 1_000_000_000) return 250;
  if (tvl >= 100_000_000) return 150;
  if (tvl >= 10_000_000) return 75;
  return 50;
}

/** Days to hold: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's core action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply ${money(capital)} of USDC to ${name} on ${chain} and keep the position open`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('liquidity')) return `Provide ${money(capital)} of liquidity to ${name}'s main pool on ${chain} and keep the position open`;
  if (c.includes('bridge')) return `Bridge ${money(capital)} of USDC to ${chain} through ${name} and use the bridged funds in its app`;
  if (c.includes('staking') || c.includes('restak')) return `Stake ${money(capital)} of the chain's staking asset through ${name} and keep the receipt token`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Deposit ${money(capital)} of USDC as margin on ${name} and open one small delta-neutral hedge`;
  if (c.includes('prediction')) return `Fund ${money(capital)} and place one market position on ${name}, then leave it to settle`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit ${money(capital)} into a ${name} vault on ${chain} and keep the vault shares`;
  if (c.includes('stable')) return `Mint or deposit ${money(capital)} of the stable asset through ${name} on ${chain}`;
  if (c.includes('rwa')) return `Mint ${money(capital)} of the protocol's yield asset on ${chain} and hold it in the same wallet`;
  if (c.includes('insurance')) return `Buy ${money(capital)} of cover from ${name} on ${chain} and keep the policy active`;
  if (c.includes('nft')) return `Buy and list one floor item on ${name} with ${money(capital)}, then keep the account active`;
  if (c.includes('launchpad')) return `Stake or commit ${money(capital)} in ${name}'s next launch round on ${chain}`;
  return `Deposit ${money(capital)} of USDC into ${name} on ${chain} and keep the position open`;
}

/** One farm step with its numbers, as the detail view's Cost vs Time table shows them. */
export interface FarmStep {
  text: string;
  cost_usd: number;
  minutes: number;
  cadence: string;
}

/** A protocol's whole farm plan: steps plus the totals the dashboard compares. */
export interface FarmPlan {
  steps: FarmStep[];
  chain: string;
  capital_usd: number;
  hold_days: number;
  weeks: number;
  gas_total_usd: number;
  active_minutes: number;
  cost_per_week_usd: number;
}

/** The farm plan for one protocol, computed from its chains, TVL and age. */
export function farmPlan(p: SnapshotProtocol, age: number | null): FarmPlan {
  const chain = p.chains[0] ?? 'its main chain';
  const gas = gasOf(chain);
  const capital = capitalFor(p.tvl_usd);
  const hold = holdDaysFor(age);
  const weeks = Math.ceil(hold / 7);
  const steps: FarmStep[] = [
    { text: `Open a fresh wallet for ${p.name} alone, fund it with ${money(gas * 2)} of gas on ${chain}, and keep the seed phrase offline`, cost_usd: round4(gas * 2), minutes: 10, cadence: 'once' },
    { text: actionFor(p, capital, chain), cost_usd: round4(gas * 2), minutes: 15, cadence: 'once' },
  ];
  if (p.chains.length > 1) {
    const second = p.chains[1]!;
    steps.push({ text: `Repeat a smaller ${money(Math.round(capital / 2))} position on ${second}, so the farm is counted on two chains`, cost_usd: round4(gasOf(second) * 2), minutes: 15, cadence: 'once' });
  }
  steps.push(
    { text: `Make one qualifying action every week for ${weeks} weeks: a small deposit, swap, borrow or vote`, cost_usd: round4(gas * weeks), minutes: 10 * weeks, cadence: 'weekly' },
    { text: `Hold the position for at least ${hold} days, so the activity lands in more than one snapshot`, cost_usd: 0, minutes: 0, cadence: 'hold' },
    { text: `Check ${p.name}'s own points or rewards page monthly and claim only from the link it publishes`, cost_usd: round4(gas), minutes: 10, cadence: 'monthly' },
    { text: `Log the wallet, dates, amounts and transaction hashes, so the position can be repeated or unwound`, cost_usd: 0, minutes: 5, cadence: 'once' },
  );
  const gas_total_usd = round4(steps.reduce((s, x) => s + x.cost_usd, 0));
  const active_minutes = steps.reduce((s, x) => s + x.minutes, 0);
  return { steps, chain, capital_usd: capital, hold_days: hold, weeks, gas_total_usd, active_minutes, cost_per_week_usd: round4(gas_total_usd / weeks) };
}

/** A step as one board.json string: action, cost and time, inside the gate's 20..600 characters. */
export function stepString(step: FarmStep): string {
  const cost = step.cost_usd > 0 ? `about ${money(step.cost_usd)} of gas` : 'no gas';
  const time = step.minutes > 0 ? `${step.minutes} minutes` : 'no active time';
  let s = `${step.text}. Cost: ${cost}. Time: ${time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Keep the position and check the protocol's own page.`;
  return s;
}

// ---------------------------------------------------------------- the board

/** One ranked row of board.json, with the model's working beside the claim. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  static_value_usd: number;
  tvl_growth_weighted_usd: number;
  momentum_lift: number;
  band_lo_usd: number;
  band_hi_usd: number;
  model: { curve_a: number; curve_b: number; category_factor: number; growth_pace: number; projection: number; maturity: number };
  farm_steps: string[];
}

/** A live-token protocol at the market's own value, with the model's static estimate beside it. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  model_estimate_usd: number | null;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  constants: typeof MODEL;
  method: MethodStats;
  category_factors: { category: string; factor: number; n: number }[];
  watchlist_size: number;
  board_size: number;
  live_size: number;
  unpriced_token_count: number;
  total_implied_usd: number;
  rows: (BoardRow & { plan: FarmPlan })[];
  live: LiveRow[];
  scatter: { tvl: number; mcap: number; est: number }[];
}

/** Build the board, the live set and the method statistics from one snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  SNAPSHOT_AS_OF = snapshot.as_of;
  const fitSet = snapshot.protocols.filter(inFitSet);
  const fit = fitPricing(fitSet);
  const watch = new Set(snapshot.watchlist);

  const scored = snapshot.protocols
    .filter(isRankable)
    .map((p) => {
      const age = ageDaysOf(p);
      const implied = impliedValue(p, fit, age);
      const statik = staticValue(p, fit, age);
      const gw = growthWeightedTvl(p.tvl_usd, p.change_7d);
      const plan = farmPlan(p, age);
      return { p, age, implied, statik, gw, plan };
    })
    .sort((x, y) => y.implied - x.implied || (x.p.slug < y.p.slug ? -1 : 1));

  const rows = scored.map((s, i) => {
    const row: BoardRow & { plan: FarmPlan } = {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      age_days: s.age,
      watchlist: watch.has(s.p.slug),
      implied_value_usd: s.implied,
      static_value_usd: s.statik,
      tvl_growth_weighted_usd: Math.round(s.gw.tvl_eff),
      momentum_lift: round4(s.implied / Math.max(1, s.statik)),
      band_lo_usd: Math.max(1, Math.round(s.implied * fit.band_lo)),
      band_hi_usd: Math.round(s.implied * fit.band_hi),
      model: {
        curve_a: round4(fit.a),
        curve_b: round4(fit.b),
        category_factor: round4(categoryFactor(s.p, fit)),
        growth_pace: round4(s.gw.pace),
        projection: round4(s.gw.projection),
        maturity: round4(maturityOf(s.age)),
      },
      farm_steps: s.plan.steps.map(stepString),
      plan: s.plan,
    };
    return row;
  });
  const board: BoardRow[] = rows.map(({ plan: _plan, ...rest }) => rest);

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((x, y) => (y.mcap_usd ?? 0) - (x.mcap_usd ?? 0) || (x.slug < y.slug ? -1 : 1))
    .slice(0, 128)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      model_estimate_usd: p.tvl_usd > 0 ? staticValue(p, fit, ageDaysOf(p)) : null,
    }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    // The snapshot's source line, with any address stripped: the dashboard shows it as text
    // and must carry no network address of its own.
    source: snapshot.source.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim(),
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    constants: MODEL,
    method: methodStats(fitSet, fit),
    category_factors: Object.keys(fit.category_log)
      .sort()
      .map((c) => ({ category: c, factor: round4(10 ** fit.category_log[c]!), n: fit.category_n[c]! })),
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    live_size: live.length,
    unpriced_token_count: snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd === null).length,
    total_implied_usd: board.reduce((s, r) => s + r.implied_value_usd, 0),
    rows,
    live,
    scatter: fitSet.map((p) => ({ tvl: p.tvl_usd, mcap: p.mcap_usd!, est: staticValue(p, fit, ageDaysOf(p)) })),
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: the seven gate rows this program controls. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  for (const r of board) if (!known.has(r.slug)) return `${r.slug} is not a snapshot protocol`;
  for (let i = 0; i < board.length; i++) {
    if (board[i]!.rank !== i + 1) return `row ${i + 1} carries rank ${board[i]!.rank}`;
    if (i > 0 && board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'every row shares one implied value: a board that ranks nothing by value is not a ranking';
  }
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
  }
  return null;
}

/** The dashboard's whole dataset as one script: no fetch, no network, same bytes every run. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
