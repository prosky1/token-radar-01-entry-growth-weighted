// Launch Radar v6 entrypoint (Node 22, standard library only).
//
// Reads the sealed snapshot (/input/snapshot.json, or --input <file|dir>), fits the model in
// lib/model.ts, writes /output/board.json and /output/data.js, copies dashboard/ and
// screenshots/ into /output, and writes /output/dossier.json with the vendored make.fun
// library. Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
// Two runs write the same bytes: the model is seeded and clock-free.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { assertBoard, assertBoardJsonText, assertDossierSize, assertSnapshot } from './lib/guards.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = flag('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launch radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
  process.exit(2);
}
const out = flag('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
assertSnapshot(snapshot);
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`launch radar: board refused: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
assertBoard(board, snapshot);
const boardText = `${JSON.stringify({ rows: board })}\n`;
assertBoardJsonText(boardText);
writeFileSync(join(out, 'board.json'), boardText);

// namesInCode: no protocol slug or name (4+ characters, whole word) may appear in the page
// source; every figure must come from the snapshot. Counted here, printed on the cover.
const dashSource = ['index.html', 'app.css', 'app.js']
  .map((name) => {
    const path = join(here, 'dashboard', name);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  })
  .join('\n');
let namesInCode = 0;
for (const p of snapshot.protocols) {
  const probes = [p.slug, p.name].filter((s) => s.length >= 4);
  const hit = probes.some((s) => {
    const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(dashSource);
  });
  if (hit) namesInCode++;
}
radar.namesInCode = namesInCode;
writeFileSync(join(out, 'data.js'), dataScript(radar));

function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashFiles = copyDir(join(here, 'dashboard'), join(out, 'dashboard'));
if (!dashFiles.includes('index.html')) {
  process.stderr.write('launch radar: dashboard/index.html is missing\n');
  process.exit(1);
}
const shots = copyDir(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`launch radar: screenshots/ holds ${shots.length} images: hand in 3 (board, detail, filtered)\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`launch radar: screenshots/${name}: name must be letters, digits and . _ -\n`);
    process.exit(1);
  }
}

const dossierText = buildDossier(out, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
});
assertDossierSize(dossierText);
writeFileSync(join(out, 'dossier.json'), dossierText);

const ev = radar.evidence;
process.stdout.write(
  `launch radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${board.length} rows\n` +
    `launch radar: value kept [${ev.keptValue.join(', ')}], odds kept [${ev.keptOdds.join(', ')}], peers ${ev.odds.peers}, Brier ten-fold ${ev.odds.tenFold} walk-forward ${ev.odds.wf} (base ${ev.odds.wfBase})\n` +
    `launch radar: verdicts ROBUST ${radar.totals.robust}, FARM ${radar.totals.farm}, MARGINAL ${radar.totals.marginal}, SKIP ${radar.totals.skip}\n` +
    `launch radar: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shots.length}), dossier.json to ${out}\n`,
);
