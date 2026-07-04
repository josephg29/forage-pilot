#!/usr/bin/env node
import 'dotenv/config';
/**
 * Build a SCREENED seed panel — the gate that fixes last night's 4/10 barren runs.
 *
 * Walks the same reproducible seed sequence the batch already uses (770010 + k*7),
 * runs forage-screen.mjs on each candidate, and accepts seeds until PANEL_SIZE of
 * them clear the forageable threshold. Because the sequence is unchanged, last
 * night's already-forested seeds carry straight over and only the barren ones
 * (770024 / 770059 / 770066 / 770073) get screened out and replaced by the next
 * passing candidates. Fully deterministic — re-running reproduces the same panel.
 *
 * Side effects (all under data/forage-pilot/):
 *   - backs up the existing seeds.json -> seeds.prescreen-<stamp>.json
 *   - writes the new accepted panel to seeds.json (what forage-batch.mjs reads)
 *   - writes the full verdict log to screen-log-<stamp>.json
 *
 * Usage:  node scripts/screen-seeds.mjs [--panel 10] [--threshold 40] [--max 40]
 */
import { spawn }         from 'node:child_process';
import fsp               from 'node:fs/promises';
import path              from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname    = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const REPORT_DIR   = path.join(PROJECT_ROOT, 'data', 'forage-pilot');
const SCREEN       = path.join(__dirname, 'forage-screen.mjs');

const arg = (flag, def) => { const i = process.argv.indexOf(flag); return i !== -1 ? process.argv[i + 1] : def; };
const PANEL_SIZE = parseInt(arg('--panel', '10'), 10);
const THRESHOLD  = parseInt(arg('--threshold', '40'), 10);
const MAX_CAND   = parseInt(arg('--max', '40'), 10);   // safety cap on candidates screened
const SEED0      = 770010, STRIDE = 7;                 // identical to forage-batch's sequence

await fsp.mkdir(REPORT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

function screenOne(seed) {
  return new Promise((resolve) => {
    const p = spawn('node', [SCREEN, '--seed', String(seed), '--threshold', String(THRESHOLD), '--json'],
      { cwd: PROJECT_ROOT, env: process.env });
    let out = '';
    p.stdout.on('data', d => { out += d.toString(); });
    p.stderr.on('data', d => process.stderr.write(d));   // live screener log passes through
    p.on('exit', () => {
      try {
        const line = out.trim().split('\n').filter(Boolean).pop();
        resolve(JSON.parse(line));
      } catch {
        resolve({ seed, verdict: 'ERROR', accept: false, logs_in_zone: null, error: 'no verdict parsed' });
      }
    });
    p.on('error', (e) => resolve({ seed, verdict: 'ERROR', accept: false, error: e.message }));
  });
}

console.error(`\n=== SEED SCREENING — target ${PANEL_SIZE} forageable seeds, threshold ${THRESHOLD} logs/zone ===\n`);
const verdicts = [];
const accepted = [];
let k = 0;
while (accepted.length < PANEL_SIZE && k < MAX_CAND) {
  const seed = SEED0 + k * STRIDE;
  k++;
  const v = await screenOne(seed);
  verdicts.push(v);
  const mark = v.accept ? `ACCEPT (${accepted.length + 1}/${PANEL_SIZE})` : v.verdict;
  console.error(`  seed ${seed}: logs=${v.logs_in_zone ?? '?'} cols=${v.tree_columns ?? '?'} -> ${mark}`);
  if (v.accept) accepted.push(seed);
}

if (accepted.length < PANEL_SIZE) {
  console.error(`\n*** WARNING: only ${accepted.length}/${PANEL_SIZE} seeds passed within ${MAX_CAND} candidates. ***`);
  console.error(`*** Raise --max or lower --threshold. Panel NOT written. ***\n`);
}

// Back up the existing panel, then write the screened one (only if full).
const seedsPath = path.join(REPORT_DIR, 'seeds.json');
let prior = null;
try { prior = await fsp.readFile(seedsPath, 'utf8'); } catch { /* none */ }
if (prior) {
  const bak = path.join(REPORT_DIR, `seeds.prescreen-${stamp}.json`);
  await fsp.writeFile(bak, prior);
  console.error(`  backed up prior seeds.json -> ${path.basename(bak)}`);
}

const logPath = path.join(REPORT_DIR, `screen-log-${stamp}.json`);
await fsp.writeFile(logPath, JSON.stringify({
  stamp, panel_size: PANEL_SIZE, threshold: THRESHOLD, candidates_screened: k,
  accepted, rejected: verdicts.filter(v => !v.accept).map(v => v.seed), verdicts,
}, null, 2));
console.error(`  screening log -> ${path.basename(logPath)}`);

if (accepted.length >= PANEL_SIZE) {
  await fsp.writeFile(seedsPath, JSON.stringify(accepted, null, 2));
  console.error(`\n  NEW SCREENED PANEL written to seeds.json:`);
  console.error(`  ${JSON.stringify(accepted)}`);
  console.error(`\n  rejected as barren: ${JSON.stringify(verdicts.filter(v => !v.accept).map(v => v.seed))}`);
  console.error(`=== DONE ===\n`);
  process.exit(0);
} else {
  process.exit(1);
}
