// Launch Radar v6 model: one sealed snapshot in, one ranked board out.
//
// Implied value = value-if-launches x token odds. Both halves are fitted on the snapshot's own
// record and every candidate term must lower the held-out miss in TWO blind tests before it is
// kept (value: leave-one-out + walk-forward; odds: ten-fold + walk-forward). A term that fails
// either test is dropped and the drop is printed on the cover. One control term (seeded noise)
// is tested on purpose: it must not help, and it does not.
//
// Value is priced off the traded tokens that launched their own token (a market cap on record,
// not an exchange, bridge or staking wrapper): ln cap on ln TVL with ridge-shrunk category
// effects. Odds are a ridge logistic over dated peers: the share of peers like a protocol that
// record a token. The odds are the peers' record to date, not a forecast and not a promise that
// any token will launch. A protocol "records no token" when the snapshot carries no market cap,
// no CoinGecko id and no symbol for it; that is a statement about the record, not proof.
//
// Everything here is deterministic: a seeded PRNG, stable sorts with slug tie-breaks, no clock
// and no ambient randomness. Two runs write the same bytes.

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

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'radar-6';

/** Categories the house rule sets aside: products of a token that already trades, or exchanges. */
const SET_ASIDE = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
]);

const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_NAME = /\b(wrapped|staked|staking)\b/i;

const DAY_MS = 86_400_000;
const REF_TVL = 100_000_000;

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** The snapshot out of a file's text, refused unless it has the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new SnapshotError('snapshot.json has no as_of date');
  }
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (!isNum(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || !isNum(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: isNum(p.change_7d) ? p.change_7d : null,
      mcap_usd: isNum(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Whole days from listed_at to as_of; null when either date is absent or unparseable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** A protocol records a token when the snapshot carries a cap, a CoinGecko id or a symbol. */
export function recordsToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

/** Set aside by the house rule: an exchange, a bridge or staking wrapper, or a versioned pool. */
export function isSetAside(p: SnapshotProtocol): boolean {
  return SET_ASIDE.has(p.category ?? '') || VERSIONED_NAME.test(p.name) || WRAPPED_NAME.test(p.name);
}

/** Rankable: records no token and is not set aside. */
export function isRankable(p: SnapshotProtocol): boolean {
  return !recordsToken(p) && !isSetAside(p);
}

/** A priced comparable: records a token with a usable cap and launched it itself. */
export function isComp(p: SnapshotProtocol): boolean {
  return recordsToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !SET_ASIDE.has(p.category ?? '');
}

/** A dated peer for the odds: has a listing date and is not an exchange or wrapper product. */
export function isPeer(p: SnapshotProtocol): boolean {
  return p.listed_at !== null && !SET_ASIDE.has(p.category ?? '');
}

// --------------------------------------------------------------- deterministic helpers

/** mulberry32: a small seeded PRNG so bootstrap refits and the control term never move. */
export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The placebo control: each protocol is handed another protocol's 7-day growth, assigned by a
 * seeded shuffle of the slug-sorted list. A real signal must beat it; the control itself must
 * not improve either held-out test, and the ladders print it either way.
 */
function shuffledGrowthControl(snapshot: Snapshot): Map<string, number> {
  const rng = makeRng(20261114);
  const sorted = [...snapshot.protocols].sort(bySlugAsc);
  const order = sorted.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  const control = new Map<string, number>();
  sorted.forEach((p, i) => {
    const donor = sorted[order[i]!]!;
    control.set(p.slug, clamp(donor.change_7d ?? 0, -60, 120) / 100);
  });
  return control;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

function quantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const pos = q * (sortedAsc.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sortedAsc.length - 1, lo + 1);
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * (pos - lo);
}

const bySlugAsc = (a: SnapshotProtocol, b: SnapshotProtocol): number =>
  a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;

function roundTo(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

/** Solve A x = b by Gauss-Jordan with partial pivoting. A is copied, never mutated. */
function solveLinear(aIn: number[][], bIn: number[]): number[] {
  const n = bIn.length;
  const m = aIn.map((row, i) => [...row, bIn[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    }
    if (piv !== col) {
      const tmp = m[col]!;
      m[col] = m[piv]!;
      m[piv] = tmp;
    }
    const pv = m[col]![col]!;
    if (Math.abs(pv) < 1e-12) continue;
    for (let j = col; j <= n; j++) m[col]![j]! /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]!;
      if (f === 0) continue;
      for (let j = col; j <= n; j++) m[r]![j]! -= f * m[col]![j]!;
    }
  }
  return m.map((row) => row[n]!);
}

/** Weighted ridge least squares: beta minimising sum w (y - X beta)^2 + sum ridge_i beta_i^2. */
function fitRidge(x: number[][], y: number[], ridge: number[], w?: number[]): number[] {
  const n = x[0]!.length;
  const a: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const b = new Array<number>(n).fill(0);
  for (let k = 0; k < x.length; k++) {
    const wk = w ? w[k]! : 1;
    for (let i = 0; i < n; i++) {
      b[i]! += wk * x[k]![i]! * y[k]!;
      for (let j = 0; j < n; j++) a[i]![j]! += wk * x[k]![i]! * x[k]![j]!;
    }
  }
  for (let i = 0; i < n; i++) a[i]![i]! += ridge[i]!;
  return solveLinear(a, b);
}

function dot(beta: number[], x: number[]): number {
  let s = 0;
  for (let i = 0; i < beta.length; i++) s += beta[i]! * x[i]!;
  return s;
}

// --------------------------------------------------------------- value-if-launches model

export type ValueTerm = 'size' | 'category' | 'family' | 'growth' | 'age' | 'chains' | 'huber' | 'control';

export interface LadderRow {
  term: string;
  loo: number;
  wf: number;
  kept: boolean;
  note: string;
}

const CATEGORY_RIDGE = 64;
const FAMILY_RIDGE = 16;

function familyKey(p: SnapshotProtocol): string {
  const first = p.name.toLowerCase().replace(/-/g, ' ').split(/\s+/)[0];
  return first && first.length > 0 ? first : p.slug;
}

interface ValueDesign {
  categories: string[];
  families: string[];
  terms: Set<ValueTerm>;
  control: Map<string, number>;
}

function valueRow(p: SnapshotProtocol, d: ValueDesign, asOf: string): number[] {
  const row: number[] = [1];
  if (d.terms.has('size')) row.push(Math.log(p.tvl_usd / REF_TVL));
  if (d.terms.has('category')) {
    for (const c of d.categories) row.push((p.category ?? '—') === c ? 1 : 0);
  }
  if (d.terms.has('family')) {
    const fk = familyKey(p);
    for (const f of d.families) row.push(fk === f ? 1 : 0);
  }
  if (d.terms.has('growth')) row.push(clamp(p.change_7d ?? 0, -60, 120) / 100);
  if (d.terms.has('age')) {
    const days = ageDays(asOf, p.listed_at) ?? 365;
    row.push(Math.log(days / 365 + 0.1));
  }
  if (d.terms.has('chains')) row.push(Math.log(Math.max(1, p.chains.length)));
  if (d.terms.has('control')) row.push(d.control.get(p.slug) ?? 0);
  return row;
}

function valueRidge(d: ValueDesign): number[] {
  const r: number[] = [0];
  if (d.terms.has('size')) r.push(0);
  if (d.terms.has('category')) for (let i = 0; i < d.categories.length; i++) r.push(CATEGORY_RIDGE);
  if (d.terms.has('family')) for (let i = 0; i < d.families.length; i++) r.push(FAMILY_RIDGE);
  if (d.terms.has('growth')) r.push(0);
  if (d.terms.has('age')) r.push(0);
  if (d.terms.has('chains')) r.push(0);
  if (d.terms.has('control')) r.push(0);
  return r;
}

function fitValue(train: SnapshotProtocol[], d: ValueDesign, asOf: string): number[] {
  const x = train.map((p) => valueRow(p, d, asOf));
  const y = train.map((p) => Math.log(p.mcap_usd!));
  const ridge = valueRidge(d);
  let beta = fitRidge(x, y, ridge);
  if (d.terms.has('huber')) {
    for (let iter = 0; iter < 6; iter++) {
      const res = train.map((_, k) => y[k]! - dot(beta, x[k]!));
      const med = median(res);
      const scale = 1.4826 * median(res.map((r) => Math.abs(r - med))) + 1e-9;
      const w = res.map((r) => (Math.abs(r) <= 1.345 * scale ? 1 : (1.345 * scale) / Math.abs(r)));
      beta = fitRidge(x, y, ridge, w);
    }
  }
  return beta;
}

function predictValue(beta: number[], p: SnapshotProtocol, d: ValueDesign, asOf: string): number {
  return Math.exp(dot(beta, valueRow(p, d, asOf)));
}

/** Typical miss: median fold error between predicted and actual caps. */
function foldMiss(pred: number[], actual: number[]): number {
  return median(pred.map((p, i) => Math.exp(Math.abs(Math.log(Math.max(p, 1)) - Math.log(actual[i]!)))));
}

interface ValueEval {
  loo: number;
  wf: number;
  looPred: Map<string, number>;
}

function evaluateValue(comps: SnapshotProtocol[], d: ValueDesign, asOf: string): ValueEval {
  const looPred = new Map<string, number>();
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    const beta = fitValue(train, d, asOf);
    looPred.set(comps[i]!.slug, predictValue(beta, comps[i]!, d, asOf));
  }
  const loo = foldMiss(
    comps.map((p) => looPred.get(p.slug)!),
    comps.map((p) => p.mcap_usd!),
  );
  const dated = comps
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : bySlugAsc(a, b)));
  const cut = Math.floor(dated.length * 0.6);
  const trainWf = dated.slice(0, cut);
  const testWf = dated.slice(cut);
  const betaWf = fitValue(trainWf, d, asOf);
  const wf = foldMiss(
    testWf.map((p) => predictValue(betaWf, p, d, asOf)),
    testWf.map((p) => p.mcap_usd!),
  );
  return { loo, wf, looPred };
}

function flatMultipleEval(comps: SnapshotProtocol[]): { loo: number; wf: number; multiple: number } {
  const preds = comps.map((p, i) => {
    const med = median(comps.filter((_, j) => j !== i).map((q) => q.mcap_usd! / q.tvl_usd));
    return med * p.tvl_usd;
  });
  const loo = foldMiss(
    preds,
    comps.map((p) => p.mcap_usd!),
  );
  const dated = comps
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : bySlugAsc(a, b)));
  const cut = Math.floor(dated.length * 0.6);
  const medWf = median(dated.slice(0, cut).map((q) => q.mcap_usd! / q.tvl_usd));
  const wf = foldMiss(
    dated.slice(cut).map((p) => medWf * p.tvl_usd),
    dated.slice(cut).map((p) => p.mcap_usd!),
  );
  return { loo, wf, multiple: median(comps.map((q) => q.mcap_usd! / q.tvl_usd)) };
}

export interface ValueModel {
  beta: number[];
  design: ValueDesign;
  ladder: LadderRow[];
  keptTerms: string[];
  comps: SnapshotProtocol[];
  looPred: Map<string, number>;
  bandLo: number;
  bandHi: number;
  bandWideLo: number;
  bandWideHi: number;
  coverMidLoo: number;
  coverWideLoo: number;
  coverMidWf: number;
  coverWideWf: number;
  within3xLoo: number;
  within3xWf: number;
  wfTestCount: number;
  valueAtRef: number;
  slope: number;
  chainsCoef: number | null;
  categoryEffects: Map<string, number>;
}

const VALUE_CANDIDATES: { term: ValueTerm; label: string }[] = [
  { term: 'size', label: '+ size curve, ln TVL' },
  { term: 'category', label: '+ category effect, ridge 64' },
  { term: 'family', label: '+ family effect, ridge 16' },
  { term: 'growth', label: '+ 7-day TVL growth' },
  { term: 'age', label: '+ age, ln years listed' },
  { term: 'chains', label: '+ chain count, ln' },
  { term: 'huber', label: '+ Huber weights' },
  { term: 'control', label: '+ control: growth of another row' },
];

export function buildValueModel(snapshot: Snapshot): ValueModel {
  const asOf = snapshot.as_of;
  const comps = snapshot.protocols.filter(isComp).sort(bySlugAsc);
  const control = shuffledGrowthControl(snapshot);

  const flat = flatMultipleEval(comps);
  const ladder: LadderRow[] = [
    { term: 'flat median multiple', loo: roundTo(flat.loo, 2), wf: roundTo(flat.wf, 2), kept: false, note: 'baseline' },
  ];

  const kept = new Set<ValueTerm>();
  let bestLoo = flat.loo;
  let bestWf = flat.wf;
  let bestEval: ValueEval | null = null;

  const designFor = (terms: Set<ValueTerm>): ValueDesign => ({
    categories: [...new Set(comps.map((p) => p.category ?? '—'))].sort(),
    families: [...new Set(comps.map(familyKey))].sort(),
    terms,
    control,
  });

  for (const cand of VALUE_CANDIDATES) {
    const trial = new Set(kept);
    trial.add(cand.term);
    const ev = evaluateValue(comps, designFor(trial), asOf);
    const improves = ev.loo < bestLoo && ev.wf < bestWf;
    if (cand.term === 'control') {
      ladder.push({
        term: cand.label,
        loo: roundTo(ev.loo, 2),
        wf: roundTo(ev.wf, 2),
        kept: false,
        note: improves ? 'helped: fit distrusted' : 'must not help',
      });
      continue;
    }
    if (improves) {
      kept.add(cand.term);
      bestLoo = ev.loo;
      bestWf = ev.wf;
      bestEval = ev;
      ladder.push({ term: cand.label, loo: roundTo(ev.loo, 2), wf: roundTo(ev.wf, 2), kept: true, note: 'kept' });
    } else {
      ladder.push({ term: cand.label, loo: roundTo(ev.loo, 2), wf: roundTo(ev.wf, 2), kept: false, note: 'tested, not kept' });
    }
  }

  const design = designFor(kept);
  const beta = fitValue(comps, design, asOf);
  const finalEval = bestEval ?? evaluateValue(comps, design, asOf);

  // Bands from leave-one-out log residuals of the kept model; coverage measured, never assumed.
  const logRes = comps
    .map((p) => Math.log(p.mcap_usd!) - Math.log(Math.max(finalEval.looPred.get(p.slug)!, 1)))
    .sort((a, b) => a - b);
  const bandLo = Math.exp(quantile(logRes, 0.25));
  const bandHi = Math.exp(quantile(logRes, 0.75));
  const bandWideLo = Math.exp(quantile(logRes, 0.1));
  const bandWideHi = Math.exp(quantile(logRes, 0.9));

  const dated = comps
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : bySlugAsc(a, b)));
  const cut = Math.floor(dated.length * 0.6);
  const betaWf = fitValue(dated.slice(0, cut), design, asOf);
  const wfTest = dated.slice(cut);
  const wfPred = new Map(wfTest.map((p) => [p.slug, predictValue(betaWf, p, design, asOf)]));

  const cover = (pred: Map<string, number>, set: SnapshotProtocol[], lo: number, hi: number): number =>
    set.filter((p) => {
      const ratio = p.mcap_usd! / pred.get(p.slug)!;
      return ratio >= lo && ratio <= hi;
    }).length / set.length;
  const within3 = (pred: Map<string, number>, set: SnapshotProtocol[]): number =>
    set.filter((p) => {
      const ratio = p.mcap_usd! / pred.get(p.slug)!;
      return ratio >= 1 / 3 && ratio <= 3;
    }).length / set.length;

  const idxOf = (term: ValueTerm): number => {
    let i = 1;
    if (kept.has('size')) {
      if (term === 'size') return i;
      i++;
    }
    if (kept.has('category')) i += design.categories.length;
    if (kept.has('family')) i += design.families.length;
    if (kept.has('growth')) {
      if (term === 'growth') return i;
      i++;
    }
    if (kept.has('age')) {
      if (term === 'age') return i;
      i++;
    }
    if (kept.has('chains')) {
      if (term === 'chains') return i;
      i++;
    }
    return -1;
  };

  const categoryEffects = new Map<string, number>();
  if (kept.has('category')) {
    const start = 1 + (kept.has('size') ? 1 : 0);
    design.categories.forEach((c, k) => categoryEffects.set(c, Math.exp(beta[start + k]!)));
  }

  return {
    beta,
    design,
    ladder,
    keptTerms: [...kept].sort(),
    comps,
    looPred: finalEval.looPred,
    bandLo,
    bandHi,
    bandWideLo,
    bandWideHi,
    coverMidLoo: cover(finalEval.looPred, comps, bandLo, bandHi),
    coverWideLoo: cover(finalEval.looPred, comps, bandWideLo, bandWideHi),
    coverMidWf: cover(wfPred, wfTest, bandLo, bandHi),
    coverWideWf: cover(wfPred, wfTest, bandWideLo, bandWideHi),
    within3xLoo: within3(finalEval.looPred, comps),
    within3xWf: within3(wfPred, wfTest),
    wfTestCount: wfTest.length,
    valueAtRef: Math.exp(beta[0]!),
    slope: kept.has('size') ? beta[idxOf('size')]! : 0,
    chainsCoef: kept.has('chains') ? beta[idxOf('chains')]! : null,
    categoryEffects,
  };
}

/** Value-if-launches for any protocol under the kept model. */
export function valueIfLaunches(vm: ValueModel, p: SnapshotProtocol, asOf: string): number {
  return predictValue(vm.beta, p, vm.design, asOf);
}

/** Published value coefficients at full precision: the page recomputes rows to the dollar. */
export function valueCoefficients(vm: ValueModel): Record<string, unknown> {
  const cat: Record<string, number> = {};
  for (const [k, v] of [...vm.categoryEffects.entries()].sort()) cat[k] = v;
  return {
    at100m: vm.valueAtRef,
    slope: vm.slope,
    chains: vm.chainsCoef,
    category: cat,
  };
}

// --------------------------------------------------------------- token odds model

export type OddsTerm = 'years' | 'share' | 'size' | 'growth' | 'chains' | 'age2' | 'control';

export interface OddsLadderRow {
  term: string;
  tenFold: number;
  tenFoldAcc: number;
  wf: number;
  wfAcc: number;
  kept: boolean;
  note: string;
}

const ODDS_RIDGE = 1;
const SHARE_PSEUDO = 10;

function categoryShares(train: SnapshotProtocol[]): { share: Map<string, number>; base: number } {
  const total = new Map<string, number>();
  const token = new Map<string, number>();
  for (const p of train) {
    const c = p.category ?? '—';
    total.set(c, (total.get(c) ?? 0) + 1);
    if (recordsToken(p)) token.set(c, (token.get(c) ?? 0) + 1);
  }
  const base = train.filter(recordsToken).length / train.length;
  const share = new Map<string, number>();
  for (const [c, n] of total) share.set(c, ((token.get(c) ?? 0) + SHARE_PSEUDO * base) / (n + SHARE_PSEUDO));
  return { share, base };
}

function oddsRow(
  p: SnapshotProtocol,
  terms: Set<OddsTerm>,
  share: Map<string, number>,
  base: number,
  control: Map<string, number>,
  asOf: string,
): number[] {
  const row: number[] = [1];
  const days = ageDays(asOf, p.listed_at) ?? 365;
  const logYears = Math.log(days / 365 + 0.1);
  if (terms.has('years')) row.push(logYears);
  if (terms.has('share')) row.push(share.get(p.category ?? '—') ?? base);
  if (terms.has('size')) row.push(Math.log(p.tvl_usd / REF_TVL));
  if (terms.has('growth')) row.push(clamp(p.change_7d ?? 0, -60, 120) / 100);
  if (terms.has('chains')) row.push(Math.log(Math.max(1, p.chains.length)));
  if (terms.has('age2')) row.push(logYears * logYears);
  if (terms.has('control')) row.push(control.get(p.slug) ?? 0);
  return row;
}

/** Ridge logistic regression by Newton steps with a convergence stop. */
function fitLogistic(x: number[][], y: number[]): number[] {
  const n = x[0]!.length;
  let beta = new Array<number>(n).fill(0);
  for (let iter = 0; iter < 60; iter++) {
    const g = new Array<number>(n).fill(0);
    const h: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    for (let k = 0; k < x.length; k++) {
      const z = clamp(dot(beta, x[k]!), -30, 30);
      const pr = 1 / (1 + Math.exp(-z));
      for (let i = 0; i < n; i++) {
        g[i]! += x[k]![i]! * (pr - y[k]!);
        for (let j = 0; j < n; j++) h[i]![j]! += x[k]![i]! * x[k]![j]! * pr * (1 - pr);
      }
    }
    for (let i = 1; i < n; i++) {
      g[i]! += ODDS_RIDGE * beta[i]!;
      h[i]![i]! += ODDS_RIDGE;
    }
    const step = solveLinear(h, g);
    beta = beta.map((b, i) => b - step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return beta;
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}

function brierScore(pred: number[], y: number[]): number {
  return pred.reduce((s, p, i) => s + (p - y[i]!) ** 2, 0) / y.length;
}

function accuracy(pred: number[], y: number[]): number {
  return pred.filter((p, i) => (p >= 0.5) === (y[i] === 1)).length / y.length;
}

interface OddsEval {
  tenFold: number;
  tenFoldAcc: number;
  wf: number;
  wfAcc: number;
  wfBase: number;
}

function evaluateOdds(peers: SnapshotProtocol[], terms: Set<OddsTerm>, control: Map<string, number>, asOf: string): OddsEval {
  const y = peers.map((p) => (recordsToken(p) ? 1 : 0));
  const bySlug = peers.map((_, i) => i).sort((a, b) => bySlugAsc(peers[a]!, peers[b]!));
  const pred = new Array<number>(peers.length).fill(0);
  for (let fold = 0; fold < 10; fold++) {
    const testIdx = bySlug.filter((_, k) => k % 10 === fold);
    const trainIdx = bySlug.filter((_, k) => k % 10 !== fold);
    const train = trainIdx.map((i) => peers[i]!);
    const { share, base } = categoryShares(train);
    const beta = fitLogistic(
      train.map((p) => oddsRow(p, terms, share, base, control, asOf)),
      trainIdx.map((i) => y[i]!),
    );
    for (const i of testIdx) pred[i] = sigmoid(dot(beta, oddsRow(peers[i]!, terms, share, base, control, asOf)));
  }
  const byDate = peers
    .map((_, i) => i)
    .sort((a, b) => {
      const da = peers[a]!.listed_at!;
      const db = peers[b]!.listed_at!;
      return da < db ? -1 : da > db ? 1 : bySlugAsc(peers[a]!, peers[b]!);
    });
  const cut = Math.floor(byDate.length / 2);
  const trainIdx = byDate.slice(0, cut);
  const testIdx = byDate.slice(cut);
  const train = trainIdx.map((i) => peers[i]!);
  const { share, base } = categoryShares(train);
  const beta = fitLogistic(
    train.map((p) => oddsRow(p, terms, share, base, control, asOf)),
    trainIdx.map((i) => y[i]!),
  );
  const wfPred = testIdx.map((i) => sigmoid(dot(beta, oddsRow(peers[i]!, terms, share, base, control, asOf))));
  const wfY = testIdx.map((i) => y[i]!);
  return {
    tenFold: brierScore(pred, y),
    tenFoldAcc: accuracy(pred, y),
    wf: brierScore(wfPred, wfY),
    wfAcc: accuracy(wfPred, wfY),
    wfBase: brierScore(
      wfY.map(() => base),
      wfY,
    ),
  };
}

export interface OddsModel {
  beta: number[];
  terms: Set<OddsTerm>;
  share: Map<string, number>;
  base: number;
  ladder: OddsLadderRow[];
  keptTerms: string[];
  peers: SnapshotProtocol[];
  baseRate: number;
  tenFold: number;
  wf: number;
  wfBase: number;
  buckets: { label: string; peers: number; recordPct: number }[];
}

const ODDS_CANDIDATES: { term: OddsTerm; label: string }[] = [
  { term: 'years', label: '+ age, ln years listed' },
  { term: 'share', label: '+ category token share, shrunk' },
  { term: 'size', label: '+ size, ln TVL' },
  { term: 'growth', label: '+ 7-day TVL growth' },
  { term: 'chains', label: '+ chain count, ln' },
  { term: 'age2', label: '+ age squared' },
  { term: 'control', label: '+ control: growth of another row' },
];

export function buildOddsModel(snapshot: Snapshot): OddsModel {
  const asOf = snapshot.as_of;
  const peers = snapshot.protocols.filter(isPeer).sort(bySlugAsc);
  const control = shuffledGrowthControl(snapshot);

  const baseRate = peers.filter(recordsToken).length / peers.length;
  const baseEval = evaluateOdds(peers, new Set(), control, asOf);
  const ladder: OddsLadderRow[] = [
    {
      term: 'base rate of peers',
      tenFold: roundTo(baseEval.tenFold, 3),
      tenFoldAcc: roundTo(baseEval.tenFoldAcc, 2),
      wf: roundTo(baseEval.wf, 3),
      wfAcc: roundTo(baseEval.wfAcc, 2),
      kept: false,
      note: 'baseline',
    },
  ];

  const kept = new Set<OddsTerm>();
  let bestTf = baseEval.tenFold;
  let bestWf = baseEval.wf;
  let finalEval = baseEval;

  for (const cand of ODDS_CANDIDATES) {
    const trial = new Set(kept);
    trial.add(cand.term);
    const ev = evaluateOdds(peers, trial, control, asOf);
    const improves = ev.tenFold < bestTf && ev.wf < bestWf;
    if (cand.term === 'control') {
      ladder.push({
        term: cand.label,
        tenFold: roundTo(ev.tenFold, 3),
        tenFoldAcc: roundTo(ev.tenFoldAcc, 2),
        wf: roundTo(ev.wf, 3),
        wfAcc: roundTo(ev.wfAcc, 2),
        kept: false,
        note: improves ? 'helped: fit distrusted' : 'must not help',
      });
      continue;
    }
    if (improves) {
      kept.add(cand.term);
      bestTf = ev.tenFold;
      bestWf = ev.wf;
      finalEval = ev;
      ladder.push({
        term: cand.label,
        tenFold: roundTo(ev.tenFold, 3),
        tenFoldAcc: roundTo(ev.tenFoldAcc, 2),
        wf: roundTo(ev.wf, 3),
        wfAcc: roundTo(ev.wfAcc, 2),
        kept: true,
        note: 'kept',
      });
    } else {
      ladder.push({
        term: cand.label,
        tenFold: roundTo(ev.tenFold, 3),
        tenFoldAcc: roundTo(ev.tenFoldAcc, 2),
        wf: roundTo(ev.wf, 3),
        wfAcc: roundTo(ev.wfAcc, 2),
        kept: false,
        note: 'tested, not kept',
      });
    }
  }

  const { share, base } = categoryShares(peers);
  const beta = fitLogistic(
    peers.map((p) => oddsRow(p, kept, share, base, control, asOf)),
    peers.map((p) => (recordsToken(p) ? 1 : 0)),
  );

  const bucketDefs = [
    { label: '0 to 1 yr', lo: 0, hi: 365 },
    { label: '1 to 2 yr', lo: 365, hi: 730 },
    { label: '2 to 3 yr', lo: 730, hi: 1095 },
    { label: '3 yr or more', lo: 1095, hi: Number.POSITIVE_INFINITY },
  ];
  const buckets = bucketDefs.map((b) => {
    const inBucket = peers.filter((p) => {
      const days = ageDays(asOf, p.listed_at) ?? 0;
      return days >= b.lo && days < b.hi;
    });
    return {
      label: b.label,
      peers: inBucket.length,
      recordPct: inBucket.length === 0 ? 0 : roundTo(inBucket.filter(recordsToken).length / inBucket.length, 3),
    };
  });

  return {
    beta,
    terms: kept,
    share,
    base,
    ladder,
    keptTerms: [...kept].sort(),
    peers,
    baseRate,
    tenFold: finalEval.tenFold,
    wf: finalEval.wf,
    wfBase: finalEval.wfBase,
    buckets,
  };
}

/** Token odds for any protocol under the kept model, with an optional age shift in days. */
export function tokenOdds(om: OddsModel, p: SnapshotProtocol, asOf: string, extraDays = 0): number {
  const shifted: SnapshotProtocol =
    extraDays === 0
      ? p
      : { ...p, listed_at: p.listed_at === null ? p.listed_at : shiftDate(p.listed_at, -extraDays) };
  return sigmoid(dot(om.beta, oddsRow(shifted, om.terms, om.share, om.base, new Map(), asOf)));
}

function shiftDate(iso: string, days: number): string {
  const t = Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS;
  return new Date(t).toISOString().slice(0, 10);
}

/** Published odds coefficients at full precision: the page recomputes rows to the dollar. */
export function oddsCoefficients(om: OddsModel): Record<string, unknown> {
  const order: OddsTerm[] = ['years', 'share', 'size', 'growth', 'chains', 'age2'];
  const coef: Record<string, number | null> = {};
  let i = 1;
  for (const t of order) {
    if (om.terms.has(t)) {
      coef[t] = om.beta[i]!;
      i++;
    } else {
      coef[t] = null;
    }
  }
  const share: Record<string, number> = {};
  for (const [k, v] of [...om.share.entries()].sort()) share[k] = v;
  return { intercept: om.beta[0]!, coef, share, base: om.base };
}

/** FNV-1a over the published coefficients; the page recomputes it from what it received. */
export function coefficientChecksum(valueCoef: Record<string, unknown>, oddsCoef: Record<string, unknown>): string {
  const text = JSON.stringify({ v: valueCoef, o: oddsCoef });
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// --------------------------------------------------------------- farm economics

/**
 * Per-transaction cost in dollars by chain, as of the snapshot date (2026-11-14). The Ethereum
 * figure blends an approve (about 46k gas) and a swap or deposit (about 150k gas) at 4 gwei and
 * a $3,000 ether price; L2 figures are sequencer fees for the same blend; Solana and other
 * low-fee chains use their median fee. Funding costs $1 by direct exchange withdrawal on
 * Ethereum and $4 by bridge elsewhere. The table is printed on the dashboard so a reader can
 * re-price every verdict.
 */
export const CHAIN_TX_USD: Record<string, number> = {
  Ethereum: 1.8,
  Arbitrum: 0.15,
  Base: 0.12,
  Optimism: 0.12,
  Polygon: 0.1,
  Linea: 0.15,
  Mantle: 0.12,
  Ink: 0.12,
  Avalanche: 0.2,
  Binance: 0.12,
  Solana: 0.02,
  'Hyperliquid L1': 0.05,
  Plasma: 0.02,
  Sonic: 0.05,
  Sui: 0.05,
  Monad: 0.05,
  Bittensor: 0.05,
  Stellar: 0.02,
  Pharos: 0.05,
  'Robinhood Chain': 0.05,
  Tron: 0.6,
  Bitcoin: 2.5,
};
const DEFAULT_TX_USD = 0.4;
const BRIDGE_USD: Record<string, number> = { Ethereum: 1 };
const DEFAULT_BRIDGE_USD = 4;
const SLIPPAGE_RATE = 0.0005;
const PLAN_TX = 19;
// Hands-on time summed from the plan steps: 10+5+10+10+15+10 min once, plus 5 min a week
// twice over (touch + exit check) for 12 weeks, plus 5 min of ledger = 185 min, stated as 3.1 h.
const PLAN_HOURS = 3.1;
const TBILL_RATE = 0.04;
export const DROP_SHARE = 0.07;
export const HORIZON_WEEKS = 12;

export function txCostUsd(chain: string): number {
  return CHAIN_TX_USD[chain] ?? DEFAULT_TX_USD;
}

export function primaryChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'Ethereum';
}

/**
 * Default deposit: 0.02% of TVL, rounded to the nearest $500 and held between $5k and $25k.
 * Below $5k the fixed fees and 3.1 hands-on hours dominate any plausible drop, so the board
 * does not pretend a $1,000 plan is the scenario; each row also prints its minimum viable
 * capital so a smaller farmer can see where the verdict turns.
 */
export function planDeposit(tvlUsd: number): number {
  return clamp(Math.round((0.0002 * tvlUsd) / 500) * 500, 5000, 25000);
}

export interface FarmMath {
  deposit: number;
  fees: number;
  drop: number;
  net: number;
  netPerHour: number;
  tbill: number;
  verdict: 'ROBUST' | 'FARM' | 'MARGINAL' | 'SKIP';
  breakEvenDropShare: number;
  breakEvenOdds: number;
  minViableCapital: number | null;
  hours: number;
  tx: number;
  chain: string;
}

export function farmMath(
  p: SnapshotProtocol,
  implied: number,
  value: number,
  odds: number,
  bandLoFactor: number,
  depositOverride?: number,
  dropShare: number = DROP_SHARE,
  weeks: number = HORIZON_WEEKS,
): FarmMath {
  const chain = primaryChain(p);
  const deposit = depositOverride ?? planDeposit(p.tvl_usd);
  const fees = PLAN_TX * txCostUsd(chain) + (BRIDGE_USD[chain] ?? DEFAULT_BRIDGE_USD) + SLIPPAGE_RATE * deposit;
  const drop = (implied * dropShare * deposit) / (p.tvl_usd + deposit);
  const net = drop - fees;
  const tbill = deposit * TBILL_RATE * (weeks / 52);
  const lowImplied = value * bandLoFactor * odds;
  const lowDrop = (lowImplied * dropShare * deposit) / (p.tvl_usd + deposit);
  const lowNet = lowDrop - fees;
  let verdict: FarmMath['verdict'] = 'SKIP';
  if (net > 0) verdict = 'MARGINAL';
  if (net > tbill && net / PLAN_HOURS >= 25) verdict = 'FARM';
  if (verdict === 'FARM' && lowNet > tbill && lowNet / PLAN_HOURS >= 25) verdict = 'ROBUST';
  const breakEvenDropShare = implied > 0 ? (fees * (p.tvl_usd + deposit)) / (implied * deposit) : 1;
  const breakEvenOdds = value > 0 ? (fees * (p.tvl_usd + deposit)) / (value * dropShare * deposit) : 1;
  let minViableCapital: number | null = null;
  for (let dep = 500; dep <= 100000; dep += 500) {
    const f = PLAN_TX * txCostUsd(chain) + (BRIDGE_USD[chain] ?? DEFAULT_BRIDGE_USD) + SLIPPAGE_RATE * dep;
    const dr = (implied * dropShare * dep) / (p.tvl_usd + dep);
    if (dr - f > dep * TBILL_RATE * (weeks / 52)) {
      minViableCapital = dep;
      break;
    }
  }
  return {
    deposit,
    fees: roundTo(fees, 2),
    drop: roundTo(drop, 2),
    net: roundTo(net, 2),
    netPerHour: roundTo(net / PLAN_HOURS, 2),
    tbill: roundTo(tbill, 2),
    verdict,
    breakEvenDropShare: roundTo(breakEvenDropShare, 4),
    breakEvenOdds: roundTo(breakEvenOdds, 4),
    minViableCapital,
    hours: PLAN_HOURS,
    tx: PLAN_TX,
    chain,
  };
}

function usdShort(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${Math.round(n / 1e3)}K`;
  return `$${Math.round(n)}`;
}

function coreAction(p: SnapshotProtocol, deposit: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  const amt = `$${deposit.toLocaleString('en-US')}`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('basis')) {
    return `Supply ${amt} of USDC to ${name}'s largest lending market on ${chain}; start with a $100 test supply, confirm the receipt balance, then add the rest.`;
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('farm')) {
    return `Add ${amt} of liquidity to ${name}'s deepest pool on ${chain}; start with a $100 test position, confirm the LP balance, then add the rest.`;
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return `Deposit ${amt} of USDC into ${name}'s largest vault on ${chain}; start with a $100 test deposit, confirm the vault shares, then add the rest.`;
  }
  if (c.includes('rwa')) {
    return `Mint or buy ${amt} of ${name}'s yield asset on ${chain} through its own app; start with $100, confirm the balance, then add the rest.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) {
    return `Deposit ${amt} of USDC as margin on ${name} and open one small hedged position; keep leverage at 1x and record the entry.`;
  }
  if (c.includes('prediction')) {
    return `Fund ${amt} on ${name} and place one small market position you can explain in one sentence; keep the rest as idle balance.`;
  }
  if (c.includes('stable')) {
    return `Mint or deposit ${amt} of the stable asset through ${name} on ${chain}; start with $100, confirm the receipt, then add the rest.`;
  }
  if (c.includes('staking') || c.includes('restak')) {
    return `Stake ${amt} of the chain's staking asset through ${name} on ${chain} and keep the receipt token in the same wallet.`;
  }
  if (c.includes('bridge')) {
    return `Bridge ${amt} of USDC to ${chain} through ${name} and use the bridged funds in its own app the same day.`;
  }
  if (c.includes('insurance')) {
    return `Buy ${amt} of cover from ${name} on ${chain} and keep the policy in the farm wallet until it expires.`;
  }
  return `Deposit ${amt} of USDC into ${name} on ${chain} through its own app; start with a $100 test deposit, confirm the balance, then add the rest.`;
}

/**
 * A 9-step farm plan derived from the protocol's own record (category, chains, TVL, age) and the
 * costed scenario. Each step carries its cost and hands-on time; the board.json strings and the
 * dashboard detail show the same plan.
 */
export function farmSteps(p: SnapshotProtocol, asOf: string, deposit: number): string[] {
  const chain = primaryChain(p);
  const tx = txCostUsd(chain);
  const bridge = BRIDGE_USD[chain] ?? DEFAULT_BRIDGE_USD;
  const age = ageDays(asOf, p.listed_at);
  const ageText = age === null ? 'an unknown listing date' : `${Math.max(1, Math.round(age / 30))} months listed`;
  const exitLevel = usdShort(p.tvl_usd * 0.83);
  const lastWeek = p.change_7d === null ? 'unreported' : `${p.change_7d > 0 ? '+' : ''}${p.change_7d.toFixed(1)}%`;
  const steps: { text: string; cost: string; time: string }[] = [
    {
      text: `Set up a fresh wallet used only for this farm and fund it with about $5 of the ${chain} gas token from an exchange withdrawal.`,
      cost: `$${(tx + 1).toFixed(2)} (one exchange withdrawal plus gas)`,
      time: '10 min hands-on',
    },
    {
      text: `Verify before signing: reach ${p.name} from its DefiLlama page (slug ${p.slug}) or its official accounts, bookmark the app, and match contract addresses against its docs. Never sign an approval from a link sent in a DM.`,
      cost: 'free (reading only)',
      time: '5 min hands-on',
    },
    {
      text: `Fund the position: withdraw USDC straight to ${chain} from an exchange that supports it, or bridge from Ethereum with a large bridge that lists ${chain}. Wait for the balance to land before continuing.`,
      cost: `$${bridge.toFixed(2)} (bridge or withdrawal fee)`,
      time: '10 min hands-on; wait 2-20 min to arrive',
    },
    {
      text: `Read the risk page first: ${p.name} is ${p.category ?? 'uncategorised'} with ${usdShort(p.tvl_usd)} of TVL and ${ageText}; note what the position stacks underneath and avoid any vault whose yield is mostly an unlisted points token.`,
      cost: 'free (reading only; the deposit is the capital at risk)',
      time: '10 min hands-on',
    },
    {
      text: coreAction(p, deposit, chain),
      cost: `$${(3 * tx).toFixed(2)} (3 transactions at about $${tx.toFixed(2)} on ${chain})`,
      time: '15 min hands-on',
    },
    {
      text: `Deepen once: hold the receipt token, or post it where ${p.name} lists a points boost (a lending market or an LP), but never loop it more than once. Activity on a second chain counts only if the same wallet does it.`,
      cost: `$${(2 * tx).toFixed(2)} (2 transactions at about $${tx.toFixed(2)} on ${chain})`,
      time: '10 min hands-on',
    },
    {
      text: `Keep a weekly cadence for ${HORIZON_WEEKS} weeks: one touch a week (a top-up, a claim, a vote) so the wallet shows steady use rather than one deposit.`,
      cost: `$${(12 * tx).toFixed(2)} (1 transaction a week at about $${tx.toFixed(2)} on ${chain})`,
      time: '5 min a week for 12 weeks hands-on',
    },
    {
      text: `Exit rule, checked weekly: withdraw if TVL prints below ${exitLevel}, which is -17% from today's ${usdShort(p.tvl_usd)} (its last week was ${lastWeek}); also exit if withdrawals pause or the team says a snapshot has already been taken.`,
      cost: 'free to check',
      time: '5 min a week for 12 weeks hands-on',
    },
    {
      text: `Record everything from the first transaction: date, transaction hash, asset, amount and dollar value of the $${deposit.toLocaleString('en-US')} deposit and of every top-up, claim and withdrawal. A claim may ask the wallet to prove its history, and a drop is taxable income in many places at its value on the day it arrives.`,
      cost: 'nothing but the ledger',
      time: '5 min hands-on',
    },
  ];
  return steps.map((s) => {
    let text = `${s.text} Cost: ${s.cost}. Time: ${s.time}.`;
    if (text.length > 600) text = `${text.slice(0, 596)}...`;
    return text;
  });
}

// --------------------------------------------------------------- board assembly

export interface BoardRow {
  rank: number;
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
  token_status: 'pre-token';
  age_days: number | null;
  watchlist: boolean;
  value_if_launches_usd: number;
  token_odds: number;
  implied_value_usd: number;
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  value: number;
  odds: number;
  implied: number;
  bandLo: number;
  bandHi: number;
  rankLo: number;
  rankHi: number;
  farm: FarmMath;
  peers: { slug: string; name: string; symbol: string | null; category: string | null; tvl: number; cap: number; blind: number; miss: number }[];
  moves: { label: string; implied: number; odds: number }[];
  steps: string[];
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  checksum: string;
  namesInCode: number;
  valueCoef: Record<string, unknown>;
  oddsCoef: Record<string, unknown>;
  band: { lo: number; hi: number; wideLo: number; wideHi: number };
  evidence: {
    comps: number;
    wfTest: number;
    valueLadder: LadderRow[];
    oddsLadder: OddsLadderRow[];
    range: { within3Loo: number; within3Wf: number; midLoo: number; midWf: number; wideLoo: number; wideWf: number };
    odds: { peers: number; baseRate: number; tenFold: number; wf: number; wfBase: number; buckets: OddsModel['buckets'] };
    keptValue: string[];
    keptOdds: string[];
    bootstrap: { refits: number; slopeSignHold: number; chainsSignHold: number | null; oddsSignHold: Record<string, number> };
  };
  accounting: { label: string; count: number; tone: number }[];
  totals: { protocols: number; ranked: number; watchlist: number; impliedTotal: number; tvlTotal: number; farm: number; robust: number; marginal: number; skip: number };
  scatter: { points: { x: number; y: number; c: string | null }[]; curve: { x: number; y: number; lo: number; hi: number }[] };
  chainCosts: { chain: string; tx: number }[];
  rows: RadarRow[];
  trades: { slug: string; name: string; symbol: string | null; category: string | null; tvl: number; cap: number; blind: number; miss: number }[];
}

const BOOTSTRAP_REFITS = 200;

function nearestPeers(vm: ValueModel, p: SnapshotProtocol): RadarRow['peers'] {
  const logTvl = Math.log(p.tvl_usd);
  // Nearest by log-TVL distance, with a 0.7 penalty for a different category: a same-category
  // comp a hundred times smaller is not a peer, and the penalty keeps near-size comps first.
  const score = (c: SnapshotProtocol): number =>
    Math.abs(Math.log(c.tvl_usd) - logTvl) + ((c.category ?? '—') === (p.category ?? '—') ? 0 : 0.7);
  return [...vm.comps]
    .sort((a, b) => {
      const d = score(a) - score(b);
      return d !== 0 ? d : bySlugAsc(a, b);
    })
    .slice(0, 6)
    .map((c) => {
      const blind = vm.looPred.get(c.slug)!;
      return {
        slug: c.slug,
        name: c.name,
        symbol: c.symbol,
        category: c.category,
        tvl: c.tvl_usd,
        cap: c.mcap_usd!,
        blind: Math.round(blind),
        miss: roundTo(c.mcap_usd! / blind, 2),
      };
    });
}

function whatMoves(
  vm: ValueModel,
  om: OddsModel,
  p: SnapshotProtocol,
  asOf: string,
): RadarRow['moves'] {
  const baseValue = valueIfLaunches(vm, p, asOf);
  const baseOdds = tokenOdds(om, p, asOf);
  const smaller: SnapshotProtocol = { ...p, tvl_usd: Math.round(p.tvl_usd * 0.7) };
  const bigger: SnapshotProtocol = { ...p, tvl_usd: p.tvl_usd * 2 };
  const hotter: SnapshotProtocol = { ...p, change_7d: (p.change_7d ?? 0) + 20 };
  const mk = (label: string, value: number, odds: number) => ({ label, implied: Math.round(value * odds), odds: roundTo(odds, 4) });
  return [
    mk('TVL -30%', valueIfLaunches(vm, smaller, asOf), tokenOdds(om, smaller, asOf)),
    mk('TVL x2', valueIfLaunches(vm, bigger, asOf), tokenOdds(om, bigger, asOf)),
    mk('7-day growth +20 pts', baseValue, tokenOdds(om, hotter, asOf)),
    mk('+1 year, still no token', baseValue, tokenOdds(om, p, asOf, 365)),
    mk('as recorded', baseValue, baseOdds),
  ];
}

interface BootstrapResult {
  rankRanges: Map<string, { lo: number; hi: number }>;
  slopeSignHold: number;
  chainsSignHold: number | null;
  oddsSignHold: Record<string, number>;
}

function bootstrap(
  snapshot: Snapshot,
  vm: ValueModel,
  om: OddsModel,
  ranked: SnapshotProtocol[],
): BootstrapResult {
  const asOf = snapshot.as_of;
  const rng = makeRng(987654321);
  const ranksBySlug = new Map<string, number[]>(ranked.map((p) => [p.slug, []]));
  const order: OddsTerm[] = ['years', 'share', 'size', 'growth', 'chains', 'age2'];
  const oddsSignCount: Record<string, number> = {};
  for (const t of order) if (om.terms.has(t)) oddsSignCount[t] = 0;
  let slopeSign = 0;
  let chainsSign = 0;
  const slopeIdx = 1;
  const chainsIdx = vm.design.terms.has('chains')
    ? 1 +
      (vm.design.terms.has('size') ? 1 : 0) +
      (vm.design.terms.has('category') ? vm.design.categories.length : 0) +
      (vm.design.terms.has('family') ? vm.design.families.length : 0) +
      (vm.design.terms.has('growth') ? 1 : 0) +
      (vm.design.terms.has('age') ? 1 : 0)
    : -1;

  for (let r = 0; r < BOOTSTRAP_REFITS; r++) {
    const compSample = vm.comps.map(() => vm.comps[Math.floor(rng() * vm.comps.length)]!);
    const vBeta = fitValue(compSample, vm.design, asOf);
    const peerSample = om.peers.map(() => om.peers[Math.floor(rng() * om.peers.length)]!);
    const { share, base } = categoryShares(peerSample);
    const oBeta = fitLogistic(
      peerSample.map((p) => oddsRow(p, om.terms, share, base, new Map(), asOf)),
      peerSample.map((p) => (recordsToken(p) ? 1 : 0)),
    );
    if (Math.sign(vBeta[slopeIdx]!) === Math.sign(vm.beta[slopeIdx]!)) slopeSign++;
    if (chainsIdx >= 0 && Math.sign(vBeta[chainsIdx]!) === Math.sign(vm.beta[chainsIdx]!)) chainsSign++;
    let oi = 1;
    for (const t of order) {
      if (!om.terms.has(t)) continue;
      if (Math.sign(oBeta[oi]!) === Math.sign(om.beta[oi]!)) oddsSignCount[t]!++;
      oi++;
    }
    const scored = ranked
      .map((p) => ({
        slug: p.slug,
        implied:
          Math.exp(dot(vBeta, valueRow(p, vm.design, asOf))) *
          sigmoid(dot(oBeta, oddsRow(p, om.terms, share, base, new Map(), asOf))),
      }))
      .sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : 1));
    scored.forEach((s, i) => ranksBySlug.get(s.slug)!.push(i + 1));
  }

  const rankRanges = new Map<string, { lo: number; hi: number }>();
  for (const [slug, ranks] of ranksBySlug) {
    const sorted = [...ranks].sort((a, b) => a - b);
    rankRanges.set(slug, {
      lo: Math.round(quantile(sorted, 0.1)),
      hi: Math.round(quantile(sorted, 0.9)),
    });
  }
  const oddsSignHold: Record<string, number> = {};
  for (const [t, n] of Object.entries(oddsSignCount)) oddsSignHold[t] = roundTo(n / BOOTSTRAP_REFITS, 3);
  return {
    rankRanges,
    slopeSignHold: roundTo(slopeSign / BOOTSTRAP_REFITS, 3),
    chainsSignHold: chainsIdx >= 0 ? roundTo(chainsSign / BOOTSTRAP_REFITS, 3) : null,
    oddsSignHold,
  };
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  const vm = buildValueModel(snapshot);
  const om = buildOddsModel(snapshot);
  const watchlist = new Set(snapshot.watchlist);
  const ranked = snapshot.protocols.filter(isRankable).sort(bySlugAsc);
  const boot = bootstrap(snapshot, vm, om, ranked);

  const scored = ranked
    .map((p) => {
      const value = valueIfLaunches(vm, p, asOf);
      const odds = tokenOdds(om, p, asOf);
      return { p, value, odds, implied: Math.max(1, Math.round(value * odds)) };
    })
    .sort((a, b) => b.implied - a.implied || bySlugAsc(a.p, b.p));

  const board: BoardRow[] = scored.map((s, i) => {
    const deposit = planDeposit(s.p.tvl_usd);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: ageDays(asOf, s.p.listed_at),
      watchlist: watchlist.has(s.p.slug),
      value_if_launches_usd: Math.round(s.value),
      token_odds: roundTo(s.odds, 4),
      implied_value_usd: s.implied,
      farm_steps: farmSteps(s.p, asOf, deposit),
    };
  });

  const rows: RadarRow[] = scored.map((s, i) => {
    const range = boot.rankRanges.get(s.p.slug)!;
    const farm = farmMath(s.p, s.implied, s.value, s.odds, vm.bandLo);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_days: ageDays(asOf, s.p.listed_at),
      watchlist: watchlist.has(s.p.slug),
      value: Math.round(s.value),
      odds: roundTo(s.odds, 4),
      implied: s.implied,
      bandLo: Math.round(s.value * vm.bandLo * s.odds),
      bandHi: Math.round(s.value * vm.bandHi * s.odds),
      rankLo: range.lo,
      rankHi: range.hi,
      farm,
      peers: nearestPeers(vm, s.p),
      moves: whatMoves(vm, om, s.p, asOf),
      steps: board[i]!.farm_steps,
    };
  });

  // Accounting: every protocol in exactly one group.
  const tokenSet = snapshot.protocols.filter(recordsToken);
  const outSet = snapshot.protocols.filter((p) => !recordsToken(p) && isSetAside(p));
  const bridgeOut = outSet.filter((p) => ['Bridge', 'Canonical Bridge', 'Cross Chain Bridge'].includes(p.category ?? ''));
  const stakingOut = outSet.filter((p) =>
    ['Liquid Staking', 'Liquid Restaking', 'Restaked BTC'].includes(p.category ?? ''),
  );
  const cexOut = outSet.filter((p) => p.category === 'CEX');
  const versionedOut = outSet.filter((p) => !bridgeOut.includes(p) && !stakingOut.includes(p) && !cexOut.includes(p));
  const rankedWatch = ranked.filter((p) => watchlist.has(p.slug));
  const rankedEarly = ranked.filter((p) => !watchlist.has(p.slug) && p.tvl_usd < snapshot.floor_usd);
  const rankedOffList = ranked.filter((p) => !watchlist.has(p.slug) && p.tvl_usd >= snapshot.floor_usd);
  const accounting = [
    { label: 'Ranked - watchlist', count: rankedWatch.length, tone: 0 },
    { label: 'Ranked - early, below the floor', count: rankedEarly.length, tone: 1 },
    { label: 'Ranked - off-list, above the floor', count: rankedOffList.length, tone: 2 },
    { label: 'Token trades - priced comp', count: vm.comps.length, tone: 3 },
    { label: 'Token recorded - no usable cap', count: tokenSet.length - vm.comps.length, tone: 4 },
    { label: 'Out - bridge', count: bridgeOut.length, tone: 5 },
    { label: 'Out - liquid staking', count: stakingOut.length, tone: 6 },
    { label: 'Out - exchange', count: cexOut.length, tone: 7 },
    { label: 'Out - versioned or wrapped', count: versionedOut.length, tone: 8 },
  ];

  const curve: RadarData['scatter']['curve'] = [];
  for (let k = 0; k <= 24; k++) {
    const logTvl = Math.log(5e6) + (k / 24) * (Math.log(3e10) - Math.log(5e6));
    const tvl = Math.exp(logTvl);
    const mid = vm.valueAtRef * (tvl / REF_TVL) ** vm.slope;
    curve.push({ x: roundTo(logTvl, 4), y: roundTo(Math.log(mid), 4), lo: roundTo(Math.log(mid * vm.bandLo), 4), hi: roundTo(Math.log(mid * vm.bandHi), 4) });
  }

  const valueCoef = valueCoefficients(vm);
  const oddsCoef = oddsCoefficients(om);
  const radar: RadarData = {
    as_of: asOf,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    checksum: coefficientChecksum(valueCoef, oddsCoef),
    namesInCode: 0,
    valueCoef,
    oddsCoef,
    band: { lo: roundTo(vm.bandLo, 4), hi: roundTo(vm.bandHi, 4), wideLo: roundTo(vm.bandWideLo, 4), wideHi: roundTo(vm.bandWideHi, 4) },
    evidence: {
      comps: vm.comps.length,
      wfTest: vm.wfTestCount,
      valueLadder: vm.ladder,
      oddsLadder: om.ladder,
      range: {
        within3Loo: roundTo(vm.within3xLoo, 3),
        within3Wf: roundTo(vm.within3xWf, 3),
        midLoo: roundTo(vm.coverMidLoo, 3),
        midWf: roundTo(vm.coverMidWf, 3),
        wideLoo: roundTo(vm.coverWideLoo, 3),
        wideWf: roundTo(vm.coverWideWf, 3),
      },
      odds: {
        peers: om.peers.length,
        baseRate: roundTo(om.baseRate, 3),
        tenFold: roundTo(om.tenFold, 3),
        wf: roundTo(om.wf, 3),
        wfBase: roundTo(om.wfBase, 3),
        buckets: om.buckets,
      },
      keptValue: vm.keptTerms,
      keptOdds: om.keptTerms,
      bootstrap: {
        refits: BOOTSTRAP_REFITS,
        slopeSignHold: boot.slopeSignHold,
        chainsSignHold: boot.chainsSignHold,
        oddsSignHold: boot.oddsSignHold,
      },
    },
    accounting,
    totals: {
      protocols: snapshot.protocols.length,
      ranked: ranked.length,
      watchlist: snapshot.watchlist.length,
      impliedTotal: board.reduce((s, r) => s + r.implied_value_usd, 0),
      tvlTotal: ranked.reduce((s, p) => s + p.tvl_usd, 0),
      farm: rows.filter((r) => r.farm.verdict === 'FARM').length,
      robust: rows.filter((r) => r.farm.verdict === 'ROBUST').length,
      marginal: rows.filter((r) => r.farm.verdict === 'MARGINAL').length,
      skip: rows.filter((r) => r.farm.verdict === 'SKIP').length,
    },
    scatter: {
      points: vm.comps.map((p) => ({ x: roundTo(Math.log(p.tvl_usd), 4), y: roundTo(Math.log(p.mcap_usd!), 4), c: p.category })),
      curve,
    },
    chainCosts: Object.entries(CHAIN_TX_USD)
      .map(([chain, tx]) => ({ chain, tx }))
      .sort((a, b) => (a.chain < b.chain ? -1 : 1)),
    rows,
    trades: vm.comps
      .map((p) => {
        const blind = vm.looPred.get(p.slug)!;
        return {
          slug: p.slug,
          name: p.name,
          symbol: p.symbol,
          category: p.category,
          tvl: p.tvl_usd,
          cap: p.mcap_usd!,
          blind: Math.round(blind),
          miss: roundTo(p.mcap_usd! / blind, 2),
        };
      })
      .sort((a, b) => b.cap - a.cap),
  };

  return { board, radar };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100) return `the board holds ${board.length} rows, under the 100-row floor`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < byRank.length; i++) {
    if (byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) {
    return 'all rows share the same implied value';
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** The dashboard's whole dataset as one script: no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
