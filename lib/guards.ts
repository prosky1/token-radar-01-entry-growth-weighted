// Runtime guards for the token launch radar entry.
//
// Written from the competition rules (RULES.txt, "The snapshot", "The dashboard"
// and "The gate") so the program fails loudly, before anything is written,
// when its input or its board would be refused by the sealed scorer:
//
//   snapshot  - protocols is a non-empty array; every protocol carries a
//               non-empty slug and name and a numeric tvl_usd; every watchlist
//               slug names a protocol in the snapshot.
//   board     - 100..4000 rows; ranks are exactly 1..N once each;
//               implied_value_usd is a positive whole number of dollars (at
//               most 1e14), never rises as rank ascends, and is not the same
//               on every row; every watchlist slug appears; every row's slug
//               names a snapshot protocol; farm_steps holds 3..12 strings of
//               20..600 characters once trimmed.
//   output    - board.json text parses as JSON with a rows array; the dossier
//               is at most 1.5 MiB (1,572,864 bytes).
//
// Every guard throws an Error naming the first problem it finds. The guards
// only read their arguments; they never change a value, so a board that
// passes them is written exactly as the model built it.

const DOSSIER_MAX_BYTES = 1_572_864;
const BOARD_MIN_ROWS = 100;
const BOARD_MAX_ROWS = 4_000;
const VALUE_MAX_USD = 100_000_000_000_000;

function fail(message: string): never {
  throw new Error(`guards: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function protocolSlugs(snapshot: Record<string, unknown>): Set<string> {
  const protocols = snapshot.protocols;
  if (!Array.isArray(protocols) || protocols.length === 0) {
    fail('snapshot.protocols must be a non-empty array');
  }
  const slugs = new Set<string>();
  for (let i = 0; i < protocols.length; i += 1) {
    const p: unknown = protocols[i];
    if (!isRecord(p)) fail(`snapshot.protocols[${i}] is not an object`);
    if (typeof p.slug !== 'string' || p.slug.trim() === '') {
      fail(`snapshot.protocols[${i}] has no non-empty slug`);
    }
    if (typeof p.name !== 'string' || p.name.trim() === '') {
      fail(`snapshot.protocols[${i}] (${p.slug}) has no non-empty name`);
    }
    if (typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd) || p.tvl_usd < 0) {
      fail(`snapshot.protocols[${i}] (${p.slug}) has no numeric tvl_usd`);
    }
    if (slugs.has(p.slug)) fail(`snapshot.protocols repeats slug ${p.slug}`);
    slugs.add(p.slug);
  }
  return slugs;
}

function watchlistSlugs(snapshot: Record<string, unknown>, known: Set<string>): string[] {
  const watchlist = snapshot.watchlist;
  if (!Array.isArray(watchlist)) fail('snapshot.watchlist must be an array');
  const seen = new Set<string>();
  for (let i = 0; i < watchlist.length; i += 1) {
    const slug: unknown = watchlist[i];
    if (typeof slug !== 'string' || slug === '') {
      fail(`snapshot.watchlist[${i}] is not a non-empty slug string`);
    }
    if (!known.has(slug)) {
      fail(`snapshot.watchlist names ${slug}, which is not in snapshot.protocols`);
    }
    if (seen.has(slug)) fail(`snapshot.watchlist repeats slug ${slug}`);
    seen.add(slug);
  }
  return [...seen];
}

export function assertSnapshot(snapshot: unknown): void {
  if (!isRecord(snapshot)) fail('snapshot is not an object');
  const known = protocolSlugs(snapshot);
  watchlistSlugs(snapshot, known);
}

export function assertBoard(board: unknown, snapshot: unknown): void {
  if (!isRecord(snapshot)) fail('snapshot is not an object');
  const known = protocolSlugs(snapshot);
  const watchlist = watchlistSlugs(snapshot, known);

  if (!Array.isArray(board)) fail('board is not an array of rows');
  if (board.length < BOARD_MIN_ROWS) {
    fail(`board holds ${board.length} rows, fewer than the ${BOARD_MIN_ROWS} the gate requires`);
  }
  if (board.length > BOARD_MAX_ROWS) {
    fail(`board holds ${board.length} rows, more than the ${BOARD_MAX_ROWS} the gate allows`);
  }

  const rowSlugs = new Set<string>();
  const byRank = new Map<number, number>();
  for (let i = 0; i < board.length; i += 1) {
    const row: unknown = board[i];
    if (!isRecord(row)) fail(`board row ${i} is not an object`);
    if (typeof row.slug !== 'string' || row.slug === '' || /\s/.test(row.slug)) {
      fail(`board row ${i} has no valid slug`);
    }
    if (!known.has(row.slug)) {
      fail(`board row ${i} names ${row.slug}, which the snapshot does not list`);
    }
    if (rowSlugs.has(row.slug)) fail(`board repeats slug ${row.slug}`);
    rowSlugs.add(row.slug);
    if (typeof row.name !== 'string' || row.name.trim() === '') {
      fail(`board row ${i} (${row.slug}) has no non-empty name`);
    }
    if (!isWholeNumber(row.rank) || row.rank < 1 || row.rank > board.length) {
      fail(`board row ${i} (${row.slug}) has rank ${String(row.rank)}, outside 1..${board.length}`);
    }
    if (byRank.has(row.rank)) fail(`board rank ${row.rank} appears more than once`);
    if (
      !isWholeNumber(row.implied_value_usd) ||
      row.implied_value_usd < 1 ||
      row.implied_value_usd > VALUE_MAX_USD
    ) {
      fail(`board row ${i} (${row.slug}) has implied_value_usd ${String(row.implied_value_usd)}, not a positive whole number of dollars up to ${VALUE_MAX_USD}`);
    }
    byRank.set(row.rank, row.implied_value_usd);
    const steps = row.farm_steps;
    if (!Array.isArray(steps) || steps.length < 3 || steps.length > 12) {
      fail(`board row ${i} (${row.slug}) farm_steps must hold 3..12 steps`);
    }
    for (let s = 0; s < steps.length; s += 1) {
      const step: unknown = steps[s];
      if (typeof step !== 'string') {
        fail(`board row ${i} (${row.slug}) farm_steps[${s}] is not a string`);
      }
      const len = step.trim().length;
      if (len < 20 || len > 600) {
        fail(`board row ${i} (${row.slug}) farm_steps[${s}] is ${len} characters once trimmed, outside 20..600`);
      }
    }
  }

  for (let rank = 1; rank <= board.length; rank += 1) {
    if (!byRank.has(rank)) fail(`board has no row at rank ${rank}; ranks must be exactly 1..${board.length}`);
  }
  let previous = Number.POSITIVE_INFINITY;
  let first = 0;
  let allSame = true;
  for (let rank = 1; rank <= board.length; rank += 1) {
    const value = byRank.get(rank) as number;
    if (rank === 1) first = value;
    if (value !== first) allSame = false;
    if (value > previous) {
      fail(`board implied_value_usd rises at rank ${rank} (${value} after ${previous}); rank 1 must be the most valuable`);
    }
    previous = value;
  }
  if (board.length >= 2 && allSame) {
    fail('every board row carries the same implied_value_usd; a board that ranks nothing by value is not a ranking');
  }

  for (const slug of watchlist) {
    if (!rowSlugs.has(slug)) {
      fail(`board is missing watchlist slug ${slug}; coverage must be complete`);
    }
  }
}

export function assertBoardJsonText(text: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    fail(`board.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const rows = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.rows : undefined;
  if (!Array.isArray(rows)) fail('board.json holds no rows array');
}

export function assertDossierSize(dossierText: string): void {
  const bytes = Buffer.byteLength(dossierText, 'utf8');
  if (bytes > DOSSIER_MAX_BYTES) {
    fail(`dossier.json is ${bytes} bytes, past the 1.5 MiB (${DOSSIER_MAX_BYTES} byte) cap`);
  }
}
