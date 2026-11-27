// Launch Radar v5 entrypoint (Node 22+, standard library only).
//
// Reads the sealed snapshot, scores every pre-token protocol with the model
// in lib/model.ts, writes board.json and data.js, copies dashboard/ and
// screenshots/ into the output, then writes dossier.json last with the
// vendored make.fun library so the scorer's rebuild matches byte for byte.
//
// Local run: MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function argValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = argValue('input', '/input');
if (inputArg.trim() === '') {
  process.stderr.write('launch radar v5: --input is empty\n');
  process.exit(2);
}
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launch radar v5: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const outDir = argValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
if (outDir.trim() === '') {
  process.stderr.write('launch radar v5: output directory is empty\n');
  process.exit(2);
}

let snapshotText: string;
try {
  snapshotText = readFileSync(inputFile, 'utf8');
} catch (err) {
  process.stderr.write(`launch radar v5: cannot read snapshot at ${inputFile}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
if (snapshotText.trim() === '') {
  process.stderr.write(`launch radar v5: snapshot at ${inputFile} is empty\n`);
  process.exit(2);
}
let snapshot: ReturnType<typeof parseSnapshot>;
try {
  snapshot = parseSnapshot(snapshotText);
} catch (err) {
  process.stderr.write(`launch radar v5: invalid snapshot at ${inputFile}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
if (snapshot.protocols.length === 0) {
  process.stderr.write('launch radar v5: snapshot holds zero protocols\n');
  process.exit(1);
}
let board: ReturnType<typeof buildRadar>['board'];
let radar: ReturnType<typeof buildRadar>['radar'];
try {
  ({ board, radar } = buildRadar(snapshot));
} catch (err) {
  process.stderr.write(`launch radar v5: model failed on snapshot at ${inputFile}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`launch radar v5: board refused by self-check: ${issue}\n`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

function copyDir(from: string, to: string): string[] {
  if (typeof from !== 'string' || from.trim() === '' || typeof to !== 'string' || to.trim() === '') return [];
  if (!existsSync(from)) return [];
  if (!statSync(from).isDirectory()) return [];
  mkdirSync(to, { recursive: true });
  const done: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const src = join(from, name);
    let isFile = false;
    try {
      isFile = statSync(src).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;
    try {
      copyFileSync(src, join(to, name));
    } catch (err) {
      process.stderr.write(`launch radar v5: cannot copy ${src} to ${join(to, name)}: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    done.push(name);
  }
  return done;
}

const dashFiles = copyDir(join(here, 'dashboard'), join(outDir, 'dashboard'));
const shots = copyDir(join(here, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`launch radar v5: screenshots/ holds ${shots.length} images, need 3\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`launch radar v5: bad screenshot name ${name}\n`);
    process.exit(1);
  }
}

writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const dashBytes = dashFiles.reduce((sum, name) => sum + statSync(join(outDir, 'dashboard', name)).size, 0);
const dossierBytes = statSync(join(outDir, 'dossier.json')).size;
process.stdout.write(
  `launch radar v5: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${board.length} ranked rows\n` +
    `launch radar v5: value walk-forward miss x${radar.value.wfFactor}, odds Brier ${radar.odds.walkForward} vs base ${radar.odds.walkForwardBase}\n` +
    `launch radar v5: dashboard source ${dashBytes} bytes (cap 65536), dossier ${dossierBytes} bytes (cap 1572864)\n` +
    `launch radar v5: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shots.length}), dossier.json to ${outDir}\n`,
);
