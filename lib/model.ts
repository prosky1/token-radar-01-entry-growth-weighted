// Launch Radar v5 model: one sealed snapshot in, one ranked board out.
//
// Implied value = value-if-it-launches x token odds. Both halves are fitted
// on the snapshot's own records and every term must earn its place twice:
// once leave-one-out, once walk-forward (older listings predict newer ones).
// A term that fails either held-out test is dropped and the drop is printed.
//
// Value: log10(mcap) = a + b*log10(TVL) (+ kept terms) fitted by least
// squares on priced tokens that launched their own token, then a shrunk
// per-category median-residual factor. Odds: a ridge logistic fit on dated
// peers (target: a token is recorded), read as the peers' record, never as
// a forecast of a launch. Bands come from held-out residuals and their
// measured coverage is printed next to them. 100 seeded bootstrap refits
// give each row a rank range and each kept term a sign-holds share.
//
// Nothing here reads a clock, a random source or the network: the same
// snapshot always yields the same bytes.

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

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'launch-radar-v5/1';

/** Categories whose token, if any, is another protocol's: never ranked, never a comp. */
const OUT_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

const DAY_MS = 86_400_000;
const CAT_SHRINK = 5; // category factor weight n/(n+5)
const CAT_LOG_CLAMP = 0.7; // category factor stays inside x0.2 .. x5.0
const SHARE_PSEUDO = 10; // category token-share pseudo-count
const BOOT_REPS = 100;
const BOOT_SEED = 20261114;

export interface FarmDefaults {
  deposit_usd: number;
  drop_share: number;
  horizon_weeks: number;
  tbill_rate: number;
  farm_net_per_hour: number;
}

export const FARM_DEFAULTS: FarmDefaults = {
  deposit_usd: 10_000,
  drop_share: 0.07,
  horizon_weeks: 12,
  tbill_rate: 0.04,
  farm_net_per_hour: 25,
};

/** Gas for one transaction, in USD, by chain class. Stated on the page. */
export function chainGasUsd(chain: string): number {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return 5.5;
  if (c === 'bitcoin') return 2.0;
  if (c === 'tron') return 1.5;
  if (c === 'solana') return 0.02;
  if (['base', 'arbitrum', 'arbitrum nova', 'optimism', 'linea', 'scroll', 'zksync era', 'mantle', 'blast', 'mode', 'taiko', 'zora', 'ink', 'unichain', 'soneium', 'world chain', 'abstract', 'megaeth', 'katana', 'plume', 'plume mainnet', 'fraxtal', 'manta', 'metis', 'bob', 'zircuit', 'hemi', 'lisk', 'swellchain', 'kroma', 'op_bnb', 'celo', 'gnosis', 'xdai', 'polygon zkevm', 'immutable zkevm', 'astar zkevm', 'cronos zkevm', 'x layer', 'morph', 'corn', 'stable'].includes(c)) return 0.08;
  if (['polygon', 'binance', 'bnb chain', 'avalanche', 'sonic', 'fantom', 'cronos', 'moonbeam', 'moonriver', 'aurora', 'metis', 'kava', 'canto', 'evmos', 'boba', 'boba_avax', 'boba_bnb', 'dfk', 'fuse', 'velas', 'shiden', 'astar', 'klaytn', 'kaia', 'wemix', 'core', 'bitgert', 'dogechain', 'shibarium', 'pulse', 'meme core', 'memecore', 'meter', 'energi', 'telos', 'wanchain', 'heco', 'okexchain', 'smartbch', 'ethereumpow', 'ethereumclassic'].includes(c)) return 0.1;
  return 0.25;
}

/** A finite number, else the fallback. */
function fin(v: unknown, fb: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fb;
}

export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? lo : v > 0 ? hi : lo;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return v;
  return Math.min(hi, Math.max(lo, v));
}

export function median(xs: number[]): number {
  if (!Array.isArray(xs) || xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Linear-interpolation quantile of an already sorted array. */
export function quantileSorted(s: number[], q: number): number {
  if (!Array.isArray(s) || s.length === 0) return 0;
  if (s.length === 1) return s[0]!;
  const qq = Number.isFinite(q) ? Math.min(1, Math.max(0, q)) : 0;
  const pos = qq * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(s.length - 1, lo + 1);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

export function roundTo(v: number, dp: number): number {
  if (!Number.isFinite(v)) return 0;
  if (!Number.isFinite(dp) || dp < 0 || dp > 15) return v;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/** mulberry32: a tiny seeded PRNG so bootstrap refits are byte-stable. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over a string: the model checksum the page recomputes. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= (text.charCodeAt(i) >> 8) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  if (n === 0) return [];
  if (!Array.isArray(A) || A.length !== n) throw new Error(`solveLinear: A has ${Array.isArray(A) ? A.length : 'no'} rows for b of length ${n}`);
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (piv !== col) {
      const tmp = M[col]!;
      M[col] = M[piv]!;
      M[piv] = tmp;
    }
    const d = M[col]![col]!;
    if (Math.abs(d) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let k = col; k <= n; k++) M[r]![k] = M[r]![k]! - f * M[col]![k]!;
    }
  }
  return M.map((row, i) => (Math.abs(row[i]!) < 1e-12 ? 0 : row[n]! / row[i]!));
}

/** Ordinary least squares through the normal equations. X rows already carry the intercept. */
function ols(X: number[][], y: number[]): number[] {
  if (!Array.isArray(X) || !Array.isArray(y) || X.length === 0 || y.length === 0) return [];
  if (X.length !== y.length) throw new Error(`ols: X has ${X.length} rows for y of length ${y.length}`);
  const p = X[0]!.length;
  const A: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  const b: number[] = new Array(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let j = 0; j < p; j++) {
      b[j] = b[j]! + X[i]![j]! * y[i]!;
      for (let k = 0; k < p; k++) A[j]![k] = A[j]![k]! + X[i]![j]! * X[i]![k]!;
    }
  }
  for (let j = 0; j < p; j++) A[j]![j] = A[j]![j]! + 1e-9;
  return solveLinear(A, b);
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export function parseSnapshot(text: string): Snapshot {
  if (typeof text !== 'string' || text.trim() === '') throw new SnapshotError('snapshot.json is empty');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (!Number.isFinite(Date.parse(`${o.as_of}T00:00:00Z`))) throw new SnapshotError(`snapshot.json as_of ${o.as_of} is not a real calendar date`);
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (o.source.trim() === '') throw new SnapshotError('snapshot.json source is empty');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (o.protocols.length === 0) throw new SnapshotError('snapshot.json protocols array is empty');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  if (new Set(o.watchlist as string[]).size !== (o.watchlist as string[]).length) throw new SnapshotError('snapshot.json watchlist has a duplicate slug');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string') throw new SnapshotError(`snapshot.json's protocol ${i} has no slug string`);
    if (p.slug.trim() === '') throw new SnapshotError(`snapshot.json's protocol ${i} has an empty slug`);
    if (typeof p.name !== 'string') throw new SnapshotError(`snapshot.json's protocol ${i} (${p.slug}) has no name string`);
    if (typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) throw new SnapshotError(`snapshot.json's protocol ${i} (${p.slug}) has no finite tvl_usd`);
    if (p.tvl_usd < 0) throw new SnapshotError(`snapshot.json's protocol ${i} (${p.slug}) has negative tvl_usd ${p.tvl_usd}`);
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

/** Whole days from listed_at to as_of; null when either date is missing or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** A token is recorded when any of mcap, gecko id or symbol is present. */
export function recordsToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

/** Out of the radar entirely: another protocol's token, a bridge, a staking wrapper, an exchange, a versioned pool. */
export function isOut(p: SnapshotProtocol): boolean {
  if (p.category !== null && OUT_CATS.has(p.category)) return true;
  if (VERSIONED_NAME.test(p.name)) return true;
  if (EXCHANGE_PREFIX.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  return false;
}

/** Priced comp: trades its own token with a usable cap, so it can teach the value curve. */
export function isPricedComp(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !isOut(p);
}

/** Ranked row: records no token and is not out. The watchlist is a subset of these. */
export function isRanked(p: SnapshotProtocol): boolean {
  return !recordsToken(p) && !isOut(p);
}

export type BoardGroup = 'watchlist' | 'early' | 'off-list';

export function boardGroup(p: SnapshotProtocol, snapshot: Snapshot): BoardGroup {
  if (snapshot.watchlist.includes(p.slug)) return 'watchlist';
  return p.tvl_usd >= snapshot.floor_usd ? 'off-list' : 'early';
}

// ---------------------------------------------------------------------------
// Value-if-it-launches: a size curve plus terms that must pass two tests.
// ---------------------------------------------------------------------------

export type ValueTerm = 'growth' | 'age' | 'chains';

export interface ValueSpec {
  sizeCurve: boolean;
  category: boolean;
  terms: ValueTerm[];
}

export interface ValueFit {
  flatMultiple: number;
  intercept: number;
  slope: number;
  termCoefs: Partial<Record<ValueTerm, number>>;
  catLog: Record<string, number>;
  n: number;
}

/** One priced token as the value model sees it. */
interface PricedPoint {
  slug: string;
  category: string;
  listedAt: string | null;
  logTvl: number;
  logCap: number;
  ratio: number;
  growth: number;
  ageFeat: number;
  chainsFeat: number;
}

function pricedPoint(p: SnapshotProtocol, asOf: string): PricedPoint {
  const age = ageDays(asOf, p.listed_at);
  return {
    slug: p.slug,
    category: p.category ?? '(none)',
    listedAt: p.listed_at,
    logTvl: Math.log10(Math.max(1, p.tvl_usd)),
    logCap: Math.log10(Math.max(1, p.mcap_usd ?? 1)),
    ratio: (p.mcap_usd ?? 0) / Math.max(1, p.tvl_usd),
    growth: clamp(fin(p.change_7d, 0), -30, 60) / 100,
    ageFeat: Math.log((age ?? 365) + 1),
    chainsFeat: Math.log(Math.max(1, p.chains.length)),
  };
}

function valueFeatures(pt: PricedPoint, spec: ValueSpec): number[] {
  const xs = [1];
  if (spec.sizeCurve) xs.push(pt.logTvl);
  for (const t of spec.terms) xs.push(t === 'growth' ? pt.growth : t === 'age' ? pt.ageFeat : pt.chainsFeat);
  return xs;
}

/** Fit the value model on a training set of priced points. */
function fitValue(train: PricedPoint[], spec: ValueSpec): ValueFit {
  const flatMultiple = median(train.map((t) => t.ratio));
  if (!spec.sizeCurve) return { flatMultiple, intercept: 0, slope: 0, termCoefs: {}, catLog: {}, n: train.length };
  const X = train.map((t) => valueFeatures(t, spec));
  const y = train.map((t) => t.logCap);
  const beta = ols(X, y);
  const fit: ValueFit = { flatMultiple, intercept: beta[0]!, slope: beta[1]!, termCoefs: {}, catLog: {}, n: train.length };
  spec.terms.forEach((t, i) => {
    fit.termCoefs[t] = beta[2 + i]!;
  });
  if (spec.category) {
    const byCat = new Map<string, number[]>();
    train.forEach((t, i) => {
      const pred = X[i]!.reduce((s, x, j) => s + x * beta[j]!, 0);
      const arr = byCat.get(t.category) ?? [];
      arr.push(t.logCap - pred);
      byCat.set(t.category, arr);
    });
    for (const [cat, res] of byCat) {
      const w = res.length / (res.length + CAT_SHRINK);
      fit.catLog[cat] = clamp(median(res) * w, -CAT_LOG_CLAMP, CAT_LOG_CLAMP);
    }
  }
  return fit;
}

/** Predicted log10(cap) for one priced point under a fit. */
function predictLogCap(fit: ValueFit, pt: PricedPoint, spec: ValueSpec): number {
  if (!spec.sizeCurve) return pt.logTvl + Math.log10(Math.max(1e-9, fit.flatMultiple));
  let v = fit.intercept + fit.slope * pt.logTvl;
  for (const t of spec.terms) v += (fit.termCoefs[t] ?? 0) * (t === 'growth' ? pt.growth : t === 'age' ? pt.ageFeat : pt.chainsFeat);
  if (spec.category) v += fit.catLog[pt.category] ?? 0;
  return v;
}

/** Median |log10(actual/predicted)|: the held-out miss, in log10 units. */
function missOf(errors: number[]): number {
  return median(errors.map((e) => Math.abs(e)));
}

/** Leave-one-out miss and per-point LOO predictions for a spec. */
function looValue(points: PricedPoint[], spec: ValueSpec): { miss: number; preds: number[] } {
  const errs: number[] = [];
  const preds: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const train = points.filter((_, j) => j !== i);
    const fit = fitValue(train, spec);
    const pred = predictLogCap(fit, points[i]!, spec);
    preds.push(pred);
    errs.push(points[i]!.logCap - pred);
  }
  return { miss: missOf(errs), preds };
}

/** Walk-forward miss: fit the older-listed half, predict the newer half. */
function walkForwardValue(points: PricedPoint[], spec: ValueSpec): { miss: number; testPreds: Map<string, number>; testN: number } {
  const dated = points
    .filter((p) => p.listedAt !== null)
    .sort((a, b) => (a.listedAt! < b.listedAt! ? -1 : a.listedAt! > b.listedAt! ? 1 : a.slug < b.slug ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const train = dated.slice(0, half);
  const test = dated.slice(half);
  const fit = fitValue(train, spec);
  const testPreds = new Map<string, number>();
  const errs = test.map((t) => {
    const pred = predictLogCap(fit, t, spec);
    testPreds.set(t.slug, pred);
    return t.logCap - pred;
  });
  return { miss: missOf(errs), testPreds, testN: test.length };
}

export interface TermEvidence {
  term: string;
  label: string;
  looMiss: number;
  wfMiss: number;
  kept: boolean;
  note: string;
}

export interface ValueModelResult {
  spec: ValueSpec;
  fit: ValueFit;
  evidence: TermEvidence[];
  looMiss: number;
  wfMiss: number;
  looPreds: Map<string, number>;
  wfTestPreds: Map<string, number>;
  pricedN: number;
  wfTestN: number;
}

/**
 * Test value terms one at a time on top of what is already kept. A term is
 * kept only when it lowers the miss in both held-out tests.
 */
export function fitValueModel(priced: SnapshotProtocol[], asOf: string): ValueModelResult {
  const points = priced.map((p) => pricedPoint(p, asOf)).sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const evidence: TermEvidence[] = [];
  let spec: ValueSpec = { sizeCurve: false, category: false, terms: [] };
  let best = { loo: looValue(points, spec).miss, wf: walkForwardValue(points, spec).miss };
  evidence.push({ term: 'flat', label: 'Flat multiple (median cap/TVL)', looMiss: best.loo, wfMiss: best.wf, kept: true, note: 'baseline' });

  const trySpec = (term: string, label: string, next: ValueSpec): void => {
    const loo = looValue(points, next).miss;
    const wf = walkForwardValue(points, next).miss;
    const kept = loo < best.loo - 1e-9 && wf < best.wf - 1e-9;
    evidence.push({ term, label, looMiss: loo, wfMiss: wf, kept, note: kept ? 'kept: both tests improve' : 'tested, not kept' });
    if (kept) {
      spec = next;
      best = { loo, wf };
    }
  };

  trySpec('size', 'Size curve log10(cap) ~ log10(TVL)', { ...spec, sizeCurve: true });
  trySpec('category', 'Category factor (shrunk median residual)', { ...spec, category: true });
  for (const t of ['growth', 'age', 'chains'] as ValueTerm[]) {
    const label = t === 'growth' ? '7-day growth (clamped)' : t === 'age' ? 'ln(age in days + 1)' : 'ln(chain count)';
    trySpec(t, label, { ...spec, terms: [...spec.terms, t] });
  }

  const fit = fitValue(points, spec);
  const loo = looValue(points, spec);
  const wf = walkForwardValue(points, spec);
  const looPreds = new Map(points.map((p, i) => [p.slug, loo.preds[i]!]));
  return { spec, fit, evidence, looMiss: loo.miss, wfMiss: wf.miss, looPreds, wfTestPreds: wf.testPreds, pricedN: points.length, wfTestN: wf.testN };
}

/** Value-if-it-launches in dollars for any protocol, from published (rounded) coefficients. */
export function valueIfLaunches(p: SnapshotProtocol, asOf: string, fit: ValueFit, spec: ValueSpec): number {
  const pt = pricedPoint({ ...p, mcap_usd: p.mcap_usd ?? 1 }, asOf);
  const logCap = predictLogCap(fit, pt, spec);
  return Math.max(1, Math.round(10 ** logCap));
}

/** Round a fit's coefficients so the page can recompute the board exactly. */
export function roundedValueFit(fit: ValueFit): ValueFit {
  const catLog: Record<string, number> = {};
  for (const [k, v] of Object.entries(fit.catLog)) catLog[k] = roundTo(v, 6);
  const termCoefs: Partial<Record<ValueTerm, number>> = {};
  for (const [k, v] of Object.entries(fit.termCoefs)) termCoefs[k as ValueTerm] = roundTo(v as number, 6);
  return { flatMultiple: roundTo(fit.flatMultiple, 6), intercept: roundTo(fit.intercept, 6), slope: roundTo(fit.slope, 6), termCoefs, catLog, n: fit.n };
}

// ---------------------------------------------------------------------------
// Token odds: a logistic fit on dated peers. Peers' record, not a forecast.
// ---------------------------------------------------------------------------

export type OddsFeature = 'age' | 'tvl' | 'share' | 'growth';

export interface OddsFit {
  features: OddsFeature[];
  intercept: number;
  coefs: Partial<Record<OddsFeature, number>>;
  baseRate: number;
  catShare: Record<string, number>;
  medianYears: number;
  n: number;
}

interface PeerPoint {
  slug: string;
  category: string;
  listedAt: string;
  y: number;
  years: number;
  tvlFeat: number;
  growth: number;
}

function peerPoint(p: SnapshotProtocol, asOf: string): PeerPoint {
  const days = ageDays(asOf, p.listed_at) ?? 0;
  return {
    slug: p.slug,
    category: p.category ?? '(none)',
    listedAt: p.listed_at ?? '',
    y: recordsToken(p) ? 1 : 0,
    years: days / 365.25,
    tvlFeat: Math.log(Math.max(1, p.tvl_usd) / 1e8),
    growth: clamp(fin(p.change_7d, 0), -25, 60) / 100,
  };
}

/** Shrunk category token shares from a training set of peers. */
function categoryShares(train: PeerPoint[], baseRate: number): Record<string, number> {
  const counts = new Map<string, { k: number; n: number }>();
  for (const t of train) {
    const c = counts.get(t.category) ?? { k: 0, n: 0 };
    c.n += 1;
    c.k += t.y;
    counts.set(t.category, c);
  }
  const out: Record<string, number> = {};
  for (const [cat, c] of counts) out[cat] = (c.k + SHARE_PSEUDO * baseRate) / (c.n + SHARE_PSEUDO);
  return out;
}

function oddsFeatures(pt: PeerPoint, features: OddsFeature[], shares: Record<string, number>, baseRate: number): number[] {
  const xs = [1];
  for (const f of features) {
    if (f === 'age') xs.push(Math.log(pt.years + 0.1));
    else if (f === 'tvl') xs.push(pt.tvlFeat);
    else if (f === 'share') xs.push(shares[pt.category] ?? baseRate);
    else xs.push(pt.growth);
  }
  return xs;
}

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** Ridge logistic regression by IRLS: fixed iterations, no randomness. */
function fitOdds(train: PeerPoint[], features: OddsFeature[]): OddsFit {
  if (!Array.isArray(train) || train.length === 0) return { features: [...features], intercept: 0, coefs: {}, baseRate: 0, catShare: {}, medianYears: 0, n: 0 };
  const baseRate = train.reduce((s, t) => s + t.y, 0) / Math.max(1, train.length);
  const shares = categoryShares(train, baseRate);
  const medianYears = median(train.map((t) => t.years));
  const X = train.map((t) => oddsFeatures(t, features, shares, baseRate));
  const y = train.map((t) => t.y);
  const p = X[0]!.length;
  let beta: number[] = new Array(p).fill(0);
  beta[0] = Math.log(Math.max(1e-6, baseRate) / Math.max(1e-6, 1 - baseRate));
  const ridge = 1.0;
  for (let iter = 0; iter < 30; iter++) {
    const A: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
    const g: number[] = new Array(p).fill(0);
    for (let i = 0; i < X.length; i++) {
      const z = X[i]!.reduce((s, x, j) => s + x * beta[j]!, 0);
      const mu = sigmoid(z);
      const w = Math.max(1e-6, mu * (1 - mu));
      for (let j = 0; j < p; j++) {
        g[j] = g[j]! + X[i]![j]! * (y[i]! - mu);
        for (let k = 0; k < p; k++) A[j]![k] = A[j]![k]! + w * X[i]![j]! * X[i]![k]!;
      }
    }
    for (let j = 1; j < p; j++) {
      A[j]![j] = A[j]![j]! + ridge;
      g[j] = g[j]! - ridge * beta[j]!;
    }
    const delta = solveLinear(A, g);
    let moved = 0;
    beta = beta.map((b, j) => {
      const nb = b + delta[j]!;
      moved = Math.max(moved, Math.abs(delta[j]!));
      return nb;
    });
    if (moved < 1e-9) break;
  }
  const coefs: Partial<Record<OddsFeature, number>> = {};
  features.forEach((f, i) => {
    coefs[f] = beta[1 + i]!;
  });
  return { features: [...features], intercept: beta[0]!, coefs, baseRate, catShare: shares, medianYears, n: train.length };
}

function predictOddsPt(fit: OddsFit, pt: PeerPoint): number {
  const xs = oddsFeatures(pt, fit.features, fit.catShare, fit.baseRate);
  let z = fit.intercept;
  fit.features.forEach((f, i) => {
    z += (fit.coefs[f] ?? 0) * xs[1 + i]!;
  });
  return clamp(sigmoid(z), 0.001, 0.999);
}

function brierOf(pairs: { p: number; y: number }[]): number {
  if (pairs.length === 0) return 0;
  return pairs.reduce((s, q) => s + (q.p - q.y) ** 2, 0) / pairs.length;
}

/** Ten-fold Brier with folds by sorted-slug order (deterministic). */
function tenFoldBrier(peers: PeerPoint[], features: OddsFeature[]): { brier: number; baseBrier: number } {
  const sorted = [...peers].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const pairs: { p: number; y: number }[] = [];
  const basePairs: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 10; fold++) {
    const train = sorted.filter((_, i) => i % 10 !== fold);
    const test = sorted.filter((_, i) => i % 10 === fold);
    const fit = fitOdds(train, features);
    for (const t of test) {
      pairs.push({ p: predictOddsPt(fit, t), y: t.y });
      basePairs.push({ p: fit.baseRate, y: t.y });
    }
  }
  return { brier: brierOf(pairs), baseBrier: brierOf(basePairs) };
}

/** Walk-forward Brier: fit earlier-listed peers, score later-listed ones. */
function walkForwardBrier(peers: PeerPoint[], features: OddsFeature[]): { brier: number; baseBrier: number; testN: number } {
  const sorted = [...peers].sort((a, b) => (a.listedAt < b.listedAt ? -1 : a.listedAt > b.listedAt ? 1 : a.slug < b.slug ? -1 : 1));
  const half = Math.floor(sorted.length / 2);
  const fit = fitOdds(sorted.slice(0, half), features);
  const test = sorted.slice(half);
  return {
    brier: brierOf(test.map((t) => ({ p: predictOddsPt(fit, t), y: t.y }))),
    baseBrier: brierOf(test.map((t) => ({ p: fit.baseRate, y: t.y }))),
    testN: test.length,
  };
}

export interface OddsEvidence {
  feature: string;
  label: string;
  tenFold: number;
  walkForward: number;
  kept: boolean;
  note: string;
}

export interface OddsModelResult {
  fit: OddsFit;
  evidence: OddsEvidence[];
  tenFold: number;
  tenFoldBase: number;
  walkForward: number;
  walkForwardBase: number;
  peersN: number;
  wfTestN: number;
}

/** Test odds features one at a time; keep only what improves both Brier scores. */
export function fitOddsModel(dated: SnapshotProtocol[], asOf: string): OddsModelResult {
  const peers = dated.map((p) => peerPoint(p, asOf));
  const evidence: OddsEvidence[] = [];
  let features: OddsFeature[] = [];
  const baseTf = tenFoldBrier(peers, features);
  const baseWf = walkForwardBrier(peers, features);
  let best = { tf: baseTf.brier, wf: baseWf.brier };
  evidence.push({ feature: 'base', label: 'Base rate only (intercept)', tenFold: best.tf, walkForward: best.wf, kept: true, note: 'baseline' });
  const labels: Record<OddsFeature, string> = {
    age: 'ln(years listed + 0.1)',
    tvl: 'ln(TVL / $100M)',
    share: 'Category token share (shrunk)',
    growth: '7-day growth (clamped)',
  };
  for (const f of ['age', 'tvl', 'share', 'growth'] as OddsFeature[]) {
    const next = [...features, f];
    const tf = tenFoldBrier(peers, next).brier;
    const wf = walkForwardBrier(peers, next).brier;
    const kept = tf < best.tf - 1e-9 && wf < best.wf - 1e-9;
    evidence.push({ feature: f, label: labels[f], tenFold: tf, walkForward: wf, kept, note: kept ? 'kept: both tests improve' : 'tested, not kept' });
    if (kept) {
      features = next;
      best = { tf, wf };
    }
  }
  const fit = fitOdds(peers, features);
  const tfFinal = tenFoldBrier(peers, features);
  const wfFinal = walkForwardBrier(peers, features);
  return { fit, evidence, tenFold: tfFinal.brier, tenFoldBase: tfFinal.baseBrier, walkForward: wfFinal.brier, walkForwardBase: wfFinal.baseBrier, peersN: peers.length, wfTestN: wfFinal.testN };
}

/** Round odds coefficients so the page recomputes the same odds. */
export function roundedOddsFit(fit: OddsFit): OddsFit {
  const coefs: Partial<Record<OddsFeature, number>> = {};
  for (const [k, v] of Object.entries(fit.coefs)) coefs[k as OddsFeature] = roundTo(v as number, 6);
  const catShare: Record<string, number> = {};
  for (const [k, v] of Object.entries(fit.catShare)) catShare[k] = roundTo(v, 6);
  return { features: [...fit.features], intercept: roundTo(fit.intercept, 6), coefs, baseRate: roundTo(fit.baseRate, 6), catShare, medianYears: roundTo(fit.medianYears, 6), n: fit.n };
}

/** Token odds for any protocol under the published fit. Undated rows take the peers' median age. */
export function tokenOdds(p: SnapshotProtocol, asOf: string, fit: OddsFit): number {
  const pt = peerPoint(p, asOf);
  if (p.listed_at === null) pt.years = fit.medianYears;
  return roundTo(predictOddsPt(fit, pt), 6);
}

// ---------------------------------------------------------------------------
// Bands from held-out residuals, bootstrap rank ranges, farm verdicts.
// ---------------------------------------------------------------------------

export interface Bands {
  q10: number;
  q25: number;
  q75: number;
  q90: number;
  f10: number;
  f25: number;
  f75: number;
  f90: number;
  looCov50: number;
  looCov80: number;
  wfCov50: number;
  wfCov80: number;
}

/** Band factors from LOO residual quantiles; coverage measured on walk-forward predictions. */
export function computeBands(priced: SnapshotProtocol[], asOf: string, vm: ValueModelResult): Bands {
  const points = priced.map((p) => pricedPoint(p, asOf));
  const res = points.map((pt) => pt.logCap - (vm.looPreds.get(pt.slug) ?? pt.logCap)).sort((a, b) => a - b);
  const q10 = quantileSorted(res, 0.1);
  const q25 = quantileSorted(res, 0.25);
  const q75 = quantileSorted(res, 0.75);
  const q90 = quantileSorted(res, 0.9);
  const f10 = 10 ** q10;
  const f25 = 10 ** q25;
  const f75 = 10 ** q75;
  const f90 = 10 ** q90;
  const inside = (predLog: number, actualLog: number, lo: number, hi: number): boolean => {
    const pred = 10 ** predLog;
    const actual = 10 ** actualLog;
    return actual >= pred * lo && actual <= pred * hi;
  };
  const looCov50 = points.filter((pt) => inside(vm.looPreds.get(pt.slug) ?? 0, pt.logCap, f25, f75)).length / Math.max(1, points.length);
  const looCov80 = points.filter((pt) => inside(vm.looPreds.get(pt.slug) ?? 0, pt.logCap, f10, f90)).length / Math.max(1, points.length);
  const wfPts = points.filter((pt) => vm.wfTestPreds.has(pt.slug));
  const wfCov50 = wfPts.filter((pt) => inside(vm.wfTestPreds.get(pt.slug) ?? 0, pt.logCap, f25, f75)).length / Math.max(1, wfPts.length);
  const wfCov80 = wfPts.filter((pt) => inside(vm.wfTestPreds.get(pt.slug) ?? 0, pt.logCap, f10, f90)).length / Math.max(1, wfPts.length);
  return { q10, q25, q75, q90, f10, f25, f75, f90, looCov50, looCov80, wfCov50, wfCov80 };
}

export interface BootstrapResult {
  rankRange: Map<string, { lo: number; hi: number }>;
  signHolds: { term: string; label: string; pct: number }[];
  reps: number;
}

/** 100 seeded refits over resampled priced tokens and peers. */
export function bootstrapRanks(
  priced: SnapshotProtocol[],
  dated: SnapshotProtocol[],
  ranked: SnapshotProtocol[],
  asOf: string,
  vm: ValueModelResult,
  om: OddsModelResult,
): BootstrapResult {
  const rng = mulberry32(BOOT_SEED);
  const pricedPts = priced.map((p) => pricedPoint(p, asOf));
  const peerPts = dated.map((p) => peerPoint(p, asOf));
  const ranges = new Map<string, { lo: number; hi: number }>(ranked.map((p) => [p.slug, { lo: ranked.length, hi: 1 }]));
  const fullSigns = new Map<string, number>();
  fullSigns.set('value-slope', Math.sign(vm.fit.slope));
  for (const t of vm.spec.terms) fullSigns.set(`value-${t}`, Math.sign(vm.fit.termCoefs[t] ?? 0));
  for (const f of om.fit.features) fullSigns.set(`odds-${f}`, Math.sign(om.fit.coefs[f] ?? 0));
  const holdCounts = new Map<string, number>([...fullSigns.keys()].map((k) => [k, 0]));

  for (let rep = 0; rep < BOOT_REPS; rep++) {
    const pSample = Array.from({ length: pricedPts.length }, () => pricedPts[Math.floor(rng() * pricedPts.length)]!);
    const vFit = fitValue(pSample, vm.spec);
    const oSample = Array.from({ length: peerPts.length }, () => peerPts[Math.floor(rng() * peerPts.length)]!);
    const oFit = fitOdds(oSample, om.fit.features);
    if (Math.sign(vFit.slope) === fullSigns.get('value-slope')) holdCounts.set('value-slope', (holdCounts.get('value-slope') ?? 0) + 1);
    for (const t of vm.spec.terms) if (Math.sign(vFit.termCoefs[t] ?? 0) === fullSigns.get(`value-${t}`)) holdCounts.set(`value-${t}`, (holdCounts.get(`value-${t}`) ?? 0) + 1);
    for (const f of om.fit.features) if (Math.sign(oFit.coefs[f] ?? 0) === fullSigns.get(`odds-${f}`)) holdCounts.set(`odds-${f}`, (holdCounts.get(`odds-${f}`) ?? 0) + 1);
    const scored = ranked.map((p) => {
      const pt = pricedPoint({ ...p, mcap_usd: 1 }, asOf);
      const value = 10 ** predictLogCap(vFit, pt, vm.spec);
      const peer = peerPoint(p, asOf);
      if (p.listed_at === null) peer.years = oFit.medianYears;
      return { slug: p.slug, implied: value * predictOddsPt(oFit, peer) };
    });
    scored.sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => {
      const r = ranges.get(s.slug)!;
      r.lo = Math.min(r.lo, i + 1);
      r.hi = Math.max(r.hi, i + 1);
    });
  }
  const labels: Record<string, string> = {
    'value-slope': 'Value: size-curve slope',
    'value-growth': 'Value: 7-day growth',
    'value-age': 'Value: ln(age)',
    'value-chains': 'Value: ln(chains)',
    'odds-age': 'Odds: ln(years listed)',
    'odds-tvl': 'Odds: ln(TVL)',
    'odds-share': 'Odds: category share',
    'odds-growth': 'Odds: 7-day growth',
  };
  const signHolds = [...holdCounts.entries()].map(([term, c]) => ({ term, label: labels[term] ?? term, pct: roundTo((c / BOOT_REPS) * 100, 1) }));
  return { rankRange: ranges, signHolds, reps: BOOT_REPS };
}

// ---------------------------------------------------------------------------
// Farm plans and verdicts: concrete steps, gas fees, net per hour.
// ---------------------------------------------------------------------------

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
  gasUsd: number;
  activeMin: number;
  weekly: boolean;
}

export interface FarmPlan {
  steps: FarmStep[];
  fixedFees: number;
  weeklyGas: number;
  fixedMin: number;
  weeklyMin: number;
  txCount: number;
}

export interface FarmVerdict {
  tier: 'FARM' | 'MARGINAL' | 'SKIP';
  dropUsd: number;
  feesUsd: number;
  netUsd: number;
  tbillUsd: number;
  hours: number;
  netPerHour: number;
}

function money(v: number): string {
  return `$${v.toFixed(2)}`;
}

function primaryChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The category's core position, in words a farmer can follow. */
function coreAction(p: SnapshotProtocol, chain: string): { text: string; tx: number; min: number } {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('uncollateralized')) return { text: `Supply the deposit in USDC to ${name} on ${chain} and keep the supplied position open for the whole horizon`, tx: 2, min: 12 };
  if (c.includes('dex') || c.includes('farm') || c.includes('leveraged') || c.includes('liquidity')) return { text: `Provide the deposit as liquidity to ${name}'s deepest pool on ${chain} and leave the LP position in place`, tx: 3, min: 18 };
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options') || c.includes('basis')) return { text: `Deposit the funds as margin on ${name} (${chain}) and open one small delta-neutral hedge so volume accrues without directional risk`, tx: 3, min: 20 };
  if (c.includes('prediction')) return { text: `Fund the account on ${name} (${chain}) and hold one small position in a liquid market for the horizon`, tx: 2, min: 12 };
  if (c.includes('curator') || c.includes('allocator')) return { text: `Deposit into a ${name} vault on ${chain} and keep the vault shares for the whole horizon`, tx: 2, min: 10 };
  if (c.includes('stable') || c.includes('anchor') || c.includes('decentralized btc')) return { text: `Mint or deposit the deposit through ${name} on ${chain} and hold the issued asset in the same wallet`, tx: 2, min: 12 };
  if (c.includes('rwa')) return { text: `Mint the yield asset through ${name} on ${chain} and hold it; keep the mint receipt`, tx: 2, min: 14 };
  if (c.includes('insurance')) return { text: `Buy cover from ${name} on ${chain} sized to the deposit and keep the policy active`, tx: 2, min: 12 };
  if (c.includes('yield')) return { text: `Deposit into ${name}'s main vault on ${chain} and keep the position compounding`, tx: 2, min: 10 };
  if (c.includes('restak') || c.includes('staking')) return { text: `Stake the deposit through ${name} on ${chain} and keep the receipt token in the farming wallet`, tx: 2, min: 12 };
  if (c.includes('bridge')) return { text: `Bridge the deposit through ${name} to ${chain} and use the bridged funds inside its app at least once`, tx: 2, min: 15 };
  if (c.includes('index') || c.includes('governance')) return { text: `Buy and hold the ${name} position on ${chain} and vote once if a vote is open`, tx: 2, min: 10 };
  return { text: `Deposit the funds into ${name} on ${chain} and keep the position open for the whole horizon`, tx: 2, min: 10 };
}

/** A weekly qualifying touch, by category. */
function weeklyAction(p: SnapshotProtocol): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp')) return 'add a small top-up or repay-and-reborrow a slice so the account shows fresh activity';
  if (c.includes('dex') || c.includes('liquidity')) return 'swap a small amount through the pool you seeded';
  if (c.includes('derivative') || c.includes('basis') || c.includes('options')) return 'roll or resize the hedge once';
  if (c.includes('prediction')) return 'adjust the position once';
  if (c.includes('governance') || c.includes('index')) return 'check for a vote and cast it if one is open';
  return 'make one small deposit or withdrawal so the week is not silent';
}

/**
 * A 9-step plan (10 on multi-chain protocols). Every figure comes from the
 * protocol's own category, chain, TVL and age; no name is special-cased.
 */
export function farmPlan(p: SnapshotProtocol, age: number | null): FarmPlan {
  const chain = primaryChain(p);
  const gas = chainGasUsd(chain === 'its main chain' ? 'Ethereum' : chain);
  const core = coreAction(p, chain);
  const holdWeeks = FARM_DEFAULTS.horizon_weeks;
  const exitPct = age !== null && age < 365 ? 25 : 17;
  const steps: FarmStep[] = [
    {
      text: `Use a fresh wallet holding only the farming deposit, funded on ${chain}; keep the seed phrase offline and never connect it to a claim link you did not open yourself`,
      cost: `${money(gas)} of gas to fund the wallet`,
      time: '10 minutes',
      gasUsd: gas,
      activeMin: 10,
      weekly: false,
    },
    {
      text: `Move the deposit to ${chain} by the cheapest route you already trust, and keep the bridge or exchange receipt with the wallet address`,
      cost: `${money(gas * 2)} of gas (two transactions)`,
      time: '15 minutes',
      gasUsd: gas * 2,
      activeMin: 15,
      weekly: false,
    },
    {
      text: core.text,
      cost: `${money(gas * core.tx)} of gas (${core.tx} transactions); the deposit itself stays in the position`,
      time: `${core.min} minutes to set up`,
      gasUsd: gas * core.tx,
      activeMin: core.min,
      weekly: false,
    },
    {
      text: `Once a week for ${holdWeeks} weeks, ${weeklyAction(p)} on ${p.name}; steady weekly touches read as a real user, one burst does not`,
      cost: `${money(gas)} of gas a week`,
      time: '8 minutes a week',
      gasUsd: gas,
      activeMin: 8,
      weekly: true,
    },
    {
      text: `Keep the position at or above the deposit size for all ${holdWeeks} weeks; if TVL on ${p.name} falls more than ${exitPct}% in a week, withdraw to the wallet and stop (the exit rule)`,
      cost: 'no gas unless the exit rule fires',
      time: '3 minutes a week to check',
      gasUsd: 0,
      activeMin: 3,
      weekly: true,
    },
  ];
  if (p.chains.length > 1) {
    const second = p.chains[1]!;
    const g2 = chainGasUsd(second);
    steps.push({
      text: `Repeat the core position once on ${second} with a tenth of the deposit, so the wallet is active on two of ${p.name}'s chains`,
      cost: `${money(g2 * 2)} of gas (two transactions)`,
      time: '12 minutes',
      gasUsd: g2 * 2,
      activeMin: 12,
      weekly: false,
    });
  }
  steps.push(
    {
      text: `In week 6, open ${p.name}'s own points or rewards page from its official site and screenshot the wallet's standing; claim nothing that asks for a fee`,
      cost: 'no fee to check',
      time: '8 minutes',
      gasUsd: 0,
      activeMin: 8,
      weekly: false,
    },
    {
      text: `At the end of week ${holdWeeks}, unwind in reverse order (hedge or LP first, then the core position) and move the funds back to the funding wallet`,
      cost: `${money(gas * 2)} of gas (two transactions)`,
      time: '15 minutes',
      gasUsd: gas * 2,
      activeMin: 15,
      weekly: false,
    },
    {
      text: `Log the wallet, every transaction hash, the dates and the gas paid in a farm log, so the position can be repeated or proven later`,
      cost: 'nothing but the log',
      time: '5 minutes',
      gasUsd: 0,
      activeMin: 5,
      weekly: false,
    },
    {
      text: `If a token is announced, claim only from the link ${p.name} publishes on its own site, with the same wallet, and never pay to claim`,
      cost: `${money(gas)} of gas if a claim opens`,
      time: '10 minutes if a claim opens',
      gasUsd: gas,
      activeMin: 10,
      weekly: false,
    },
  );
  const fixedFees = steps.filter((s) => !s.weekly).reduce((sum, s) => sum + s.gasUsd, 0);
  const weeklyGas = steps.filter((s) => s.weekly).reduce((sum, s) => sum + s.gasUsd, 0);
  const fixedMin = steps.filter((s) => !s.weekly).reduce((sum, s) => sum + s.activeMin, 0);
  const weeklyMin = steps.filter((s) => s.weekly).reduce((sum, s) => sum + s.activeMin, 0);
  return { steps, fixedFees, weeklyGas, fixedMin, weeklyMin, txCount: 0 };
}

/** One farm step as a board string, inside the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text}. Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The farm verdict under stated assumptions. FARM needs to beat T-bills and pay $25/hour. */
export function farmVerdict(implied: number, tvl: number, plan: FarmPlan, deposit: number, dropShare: number, weeks: number): FarmVerdict {
  const safeImplied = Number.isFinite(implied) ? implied : 0;
  const safeTvl = Number.isFinite(tvl) ? tvl : 0;
  const safeDeposit = Number.isFinite(deposit) ? deposit : 0;
  const safeShare = Number.isFinite(dropShare) ? dropShare : 0;
  const denom = safeTvl + safeDeposit;
  const dropUsd = denom > 0 ? safeImplied * safeShare * (safeDeposit / denom) : 0;
  const feesUsd = plan.fixedFees + plan.weeklyGas * weeks;
  const netUsd = dropUsd - feesUsd;
  const safeWeeks = Number.isFinite(weeks) ? weeks : 0;
  const tbillUsd = safeDeposit * FARM_DEFAULTS.tbill_rate * (safeWeeks / 52);
  const hours = (plan.fixedMin + plan.weeklyMin * safeWeeks) / 60;
  const netPerHour = hours > 0 ? netUsd / hours : 0;
  const tier: FarmVerdict['tier'] = netUsd > tbillUsd && netPerHour >= FARM_DEFAULTS.farm_net_per_hour ? 'FARM' : netUsd > 0 ? 'MARGINAL' : 'SKIP';
  return { tier, dropUsd, feesUsd, netUsd, tbillUsd, hours, netPerHour };
}

// ---------------------------------------------------------------------------
// Accounting for all 758, nearest priced peers, board assembly.
// ---------------------------------------------------------------------------

export interface Accounting {
  total: number;
  ranked: number;
  watchlist: number;
  early: number;
  offList: number;
  tokenRecorded: number;
  pricedComp: number;
  noUsableCap: number;
  out: number;
  outBridge: number;
  outLiquidStaking: number;
  outExchange: number;
  outVersioned: number;
}

/** Every protocol in exactly one group; the groups sum to the snapshot. */
export function accounting(snapshot: Snapshot): Accounting {
  const acc: Accounting = { total: snapshot.protocols.length, ranked: 0, watchlist: 0, early: 0, offList: 0, tokenRecorded: 0, pricedComp: 0, noUsableCap: 0, out: 0, outBridge: 0, outLiquidStaking: 0, outExchange: 0, outVersioned: 0 };
  for (const p of snapshot.protocols) {
    if (recordsToken(p)) {
      acc.tokenRecorded += 1;
      if (isPricedComp(p)) acc.pricedComp += 1;
      else acc.noUsableCap += 1;
    } else if (isOut(p)) {
      acc.out += 1;
      if (p.category === 'Bridge' || p.category === 'Canonical Bridge') acc.outBridge += 1;
      else if (p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC') acc.outLiquidStaking += 1;
      else if (p.category === 'CEX') acc.outExchange += 1;
      else acc.outVersioned += 1;
    } else {
      acc.ranked += 1;
      const g = boardGroup(p, snapshot);
      if (g === 'watchlist') acc.watchlist += 1;
      else if (g === 'early') acc.early += 1;
      else acc.offList += 1;
    }
  }
  return acc;
}

export interface PeerRow {
  slug: string;
  name: string;
  category: string;
  tvl_usd: number;
  mcap_usd: number;
  capTvl: number;
  looRatio: number;
}

/** The priced tokens nearest in TVL, same category first: real caps beside the model's held-out word. */
export function nearestPeers(p: SnapshotProtocol, priced: SnapshotProtocol[], looPreds: Map<string, number>, count = 6): PeerRow[] {
  const target = Math.log10(Math.max(1, p.tvl_usd));
  const scored = priced
    .map((q) => ({ q, d: Math.abs(Math.log10(Math.max(1, q.tvl_usd)) - target), same: (q.category ?? '(none)') === (p.category ?? '(none)') ? 0 : 1 }))
    .sort((a, b) => a.same - b.same || a.d - b.d || (a.q.slug < b.q.slug ? -1 : 1))
    .slice(0, count);
  return scored.map(({ q }) => {
    const pred = looPreds.get(q.slug);
    return {
      slug: q.slug,
      name: q.name,
      category: q.category ?? '(none)',
      tvl_usd: q.tvl_usd,
      mcap_usd: q.mcap_usd ?? 0,
      capTvl: roundTo((q.mcap_usd ?? 0) / Math.max(1, q.tvl_usd), 3),
      looRatio: pred === undefined ? 0 : roundTo((q.mcap_usd ?? 0) / Math.max(1, 10 ** pred), 3),
    };
  });
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  group: BoardGroup;
  value_if_launches_usd: number;
  token_odds: number;
  implied_value_usd: number;
  band_p10_usd: number;
  band_p25_usd: number;
  band_p75_usd: number;
  band_p90_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: { tier: string; drop_usd: number; fees_usd: number; net_usd: number; net_per_hour: number };
  farm_steps: string[];
}

export interface RadarRow extends Omit<BoardRow, 'farm_steps'> {
  plan: { fixedFees: number; weeklyGas: number; fixedMin: number; weeklyMin: number; steps: { text: string; cost: string; time: string }[] };
  peers: PeerRow[];
  waterfall: { label: string; value: number; miss: string }[];
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  title: string;
  checksum: string;
  coefficient_string: string;
  value: {
    spec: ValueSpec;
    fit: ValueFit;
    evidence: TermEvidence[];
    looMiss: number;
    wfMiss: number;
    looFactor: number;
    wfFactor: number;
    pricedN: number;
    wfTestN: number;
  };
  odds: {
    fit: OddsFit;
    evidence: OddsEvidence[];
    tenFold: number;
    tenFoldBase: number;
    walkForward: number;
    walkForwardBase: number;
    peersN: number;
    wfTestN: number;
  };
  bands: Bands;
  signHolds: { term: string; label: string; pct: number }[];
  bootReps: number;
  accounting: Accounting;
  farmDefaults: FarmDefaults;
  gasNote: string;
  watchlist_size: number;
  board_size: number;
  worthFarming: number;
  totalImplied: number;
  rows: RadarRow[];
}

function missFactor(miss: number): number {
  return roundTo(10 ** miss, 2);
}

/** The published coefficient string the checksum covers; the page rebuilds it. */
export function coefficientString(vFit: ValueFit, spec: ValueSpec, oFit: OddsFit): string {
  const cats = Object.keys(vFit.catLog).sort().map((k) => `${k}:${vFit.catLog[k]}`).join(',');
  const terms = spec.terms.map((t) => `${t}:${vFit.termCoefs[t] ?? 0}`).join(',');
  const odds = oFit.features.map((f) => `${f}:${oFit.coefs[f] ?? 0}`).join(',');
  return `${MODEL_VERSION}|flat:${vFit.flatMultiple}|a:${vFit.intercept}|b:${vFit.slope}|terms:${terms}|cats:${cats}|odds0:${oFit.intercept}|odds:${odds}|base:${oFit.baseRate}`;
}

/** Build the board and everything the dashboard renders. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  const priced = snapshot.protocols.filter(isPricedComp);
  const dated = snapshot.protocols.filter((p) => p.listed_at !== null);
  const ranked = snapshot.protocols.filter(isRanked);

  const vm = fitValueModel(priced, asOf);
  const om = fitOddsModel(dated, asOf);
  const vFit = roundedValueFit(vm.fit);
  const oFit = roundedOddsFit(om.fit);
  const bands = computeBands(priced, asOf, vm);
  const boot = bootstrapRanks(priced, dated, ranked, asOf, vm, om);
  const acc = accounting(snapshot);

  const wfMissByTerm = new Map(vm.evidence.map((e) => [e.term, e.wfMiss]));
  const scored = ranked.map((p) => {
    const age = ageDays(asOf, p.listed_at);
    const value = valueIfLaunches(p, asOf, vFit, vm.spec);
    const odds = tokenOdds(p, asOf, oFit);
    const implied = Math.max(1, Math.round(value * odds));
    const plan = farmPlan(p, age);
    const verdict = farmVerdict(implied, p.tvl_usd, plan, FARM_DEFAULTS.deposit_usd, FARM_DEFAULTS.drop_share, FARM_DEFAULTS.horizon_weeks);
    return { p, age, value, odds, implied, plan, verdict };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));

  const board: BoardRow[] = [];
  const rows: RadarRow[] = [];
  scored.forEach((s, i) => {
    const range = boot.rankRange.get(s.p.slug) ?? { lo: i + 1, hi: i + 1 };
    const row: BoardRow = {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_days: s.age,
      group: boardGroup(s.p, snapshot),
      value_if_launches_usd: s.value,
      token_odds: s.odds,
      implied_value_usd: s.implied,
      band_p10_usd: Math.max(1, Math.round(s.implied * bands.f10)),
      band_p25_usd: Math.max(1, Math.round(s.implied * bands.f25)),
      band_p75_usd: Math.max(1, Math.round(s.implied * bands.f75)),
      band_p90_usd: Math.max(1, Math.round(s.implied * bands.f90)),
      rank_lo: range.lo,
      rank_hi: range.hi,
      verdict: {
        tier: s.verdict.tier,
        drop_usd: roundTo(s.verdict.dropUsd, 2),
        fees_usd: roundTo(s.verdict.feesUsd, 2),
        net_usd: roundTo(s.verdict.netUsd, 2),
        net_per_hour: roundTo(s.verdict.netPerHour, 2),
      },
      farm_steps: s.plan.steps.map(stepText),
    };
    board.push(row);
    const flatVal = Math.max(1, Math.round(s.p.tvl_usd * vFit.flatMultiple));
    const sizeVal = vm.spec.sizeCurve ? Math.max(1, Math.round(10 ** (vFit.intercept + vFit.slope * Math.log10(Math.max(1, s.p.tvl_usd))))) : flatVal;
    const waterfall = [
      { label: 'TVL today', value: s.p.tvl_usd, miss: '' },
      { label: `x flat multiple ${vFit.flatMultiple}`, value: flatVal, miss: `x${missFactor(wfMissByTerm.get('flat') ?? 0)}` },
      { label: 'Size curve', value: sizeVal, miss: `x${missFactor(wfMissByTerm.get('size') ?? 0)}` },
      { label: vm.spec.category ? 'Category + kept terms' : 'Kept terms', value: s.value, miss: `x${missFactor(vm.wfMiss)}` },
      { label: `x token odds ${(s.odds * 100).toFixed(1)}%`, value: s.implied, miss: '' },
    ];
    rows.push({
      ...row,
      plan: {
        fixedFees: roundTo(s.plan.fixedFees, 2),
        weeklyGas: roundTo(s.plan.weeklyGas, 2),
        fixedMin: s.plan.fixedMin,
        weeklyMin: s.plan.weeklyMin,
        steps: s.plan.steps.map((st) => ({ text: st.text, cost: st.cost, time: st.time })),
      },
      peers: nearestPeers(s.p, priced, vm.looPreds),
      waterfall,
    });
  });

  const coefStr = coefficientString(vFit, vm.spec, oFit);
  const keptValue = vm.evidence.filter((e) => e.kept && e.term !== 'flat').length;
  const keptOdds = om.evidence.filter((e) => e.kept && e.feature !== 'base').length;
  const title = `Launch Radar v5: value and token-odds terms fitted and kept only if they pass two held-out tests (${keptValue} value terms, ${keptOdds} odds terms survived), integrity strip, net-per-hour farm verdicts, all ${acc.total} protocols accounted for`;
  const radar: RadarData = {
    as_of: asOf,
    source: snapshot.source.replace(/https?:\/\//g, ''),
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    title,
    checksum: fnv1a(coefStr),
    coefficient_string: coefStr,
    value: { spec: vm.spec, fit: vFit, evidence: vm.evidence, looMiss: vm.looMiss, wfMiss: vm.wfMiss, looFactor: missFactor(vm.looMiss), wfFactor: missFactor(vm.wfMiss), pricedN: vm.pricedN, wfTestN: vm.wfTestN },
    odds: { fit: oFit, evidence: om.evidence, tenFold: roundTo(om.tenFold, 4), tenFoldBase: roundTo(om.tenFoldBase, 4), walkForward: roundTo(om.walkForward, 4), walkForwardBase: roundTo(om.walkForwardBase, 4), peersN: om.peersN, wfTestN: om.wfTestN },
    bands,
    signHolds: boot.signHolds,
    bootReps: boot.reps,
    accounting: acc,
    farmDefaults: FARM_DEFAULTS,
    gasNote: 'Gas per transaction: Ethereum $5.50, Tron $1.50, Bitcoin $2.00, major L2s $0.08, Polygon/BNB/Avalanche class $0.10, Solana $0.02, other chains $0.25.',
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    worthFarming: board.filter((r) => r.verdict.tier === 'FARM').length,
    totalImplied: board.reduce((s, r) => s + r.implied_value_usd, 0),
    rows,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board holds ${board.length} rows, outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'a slug appears twice';
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  for (const r of board) if (!known.has(r.slug)) return `${r.slug} is not in the snapshot`;
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < byRank.length; i++) if (byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) return 'all rows share one implied value';
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) return `${r.slug} has implied value ${r.implied_value_usd}`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  return null;
}

/** The dashboard's dataset as one script: no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
