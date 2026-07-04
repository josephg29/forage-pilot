#!/usr/bin/env node
/**
 * Deterministic three-way forage report: C1 (slow silent) vs C1fast (fast silent)
 * vs C2 (fast chat), paired on seed. Consolidates the latest valid C1fast runs,
 * runs exact paired Wilcoxon signed-rank tests for the three contrasts, derives
 * a rule-based mechanism verdict, and writes a dark HTML report to AI/drafts.
 * No LLM, runs in ~1s — safe to schedule locally.
 *
 * Usage: node scripts/forage-report.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');           // /Users/shrimpy/secondmind
const DATA = path.join(__dirname, '..', 'data', 'forage-pilot');
const OUT  = path.join(ROOT, 'AI', 'drafts', 'forage-threeway-report.html');

const SEEDS = [770010, 770017, 770031, 770038, 770045, 770052, 770080, 770101, 770108, 770115];

// --- load C1 + C2 finals (per-seed net) ---
const c1 = JSON.parse(fs.readFileSync(path.join(DATA, 'c1-baseline-FINAL-n10.json')));
const c2 = JSON.parse(fs.readFileSync(path.join(DATA, 'c2-FINAL-n10.json')));
const C1 = {}; for (const r of c1.per_run) C1[r.seed] = r.net;
const C2 = {}; for (const r of c2.per_run) C2[r.seed] = r.c2_net;

// --- consolidate C1fast: latest valid (forageable, clean) report per label ---
const reps = fs.readdirSync(DATA).filter(f => /^pilot-.*-report\.json$/.test(f))
  .map(f => ({ m: fs.statSync(path.join(DATA, f)).mtimeMs, r: JSON.parse(fs.readFileSync(path.join(DATA, f))) }))
  .filter(x => /^C1fast-run\d\d$/.test(x.r.label || ''));
const byLabel = {};
for (const x of reps) {
  if (x.r.forageable === false || x.r.clean_start === false) continue;
  if (!byLabel[x.r.label] || x.m > byLabel[x.r.label].m) byLabel[x.r.label] = x;
}
const CF = {};
for (const x of Object.values(byLabel)) CF[Number(x.r.seed)] = x.r.fleet_sticks_net;

// also persist a consolidated C1fast file if complete
const cfSeeds = SEEDS.filter(s => CF[s] != null);
if (cfSeeds.length === 10) {
  fs.writeFileSync(path.join(DATA, 'c1fast-FINAL-n10.json'),
    JSON.stringify({ condition: 'C1fast_engagement', consolidated: true, n: 10,
      per_run: SEEDS.map(s => ({ seed: s, net: CF[s] })) }, null, 2));
}

// --- exact paired Wilcoxon signed-rank (enumerate 2^n sign sets) ---
function wilcoxon(diffs) {
  const nz = diffs.filter(d => d !== 0);
  const n = nz.length;
  if (n === 0) return null;
  const abs = nz.map(Math.abs);
  const order = abs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const ranks = new Array(n);
  for (let i = 0; i < n;) { let j = i; while (j < n && order[j][0] === order[i][0]) j++; const rr = (i + 1 + j) / 2; for (let k = i; k < j; k++) ranks[order[k][1]] = rr; i = j; }
  let Wp = 0, Wn = 0; nz.forEach((d, i) => { if (d > 0) Wp += ranks[i]; else Wn += ranks[i]; });
  const total = n * (n + 1) / 2, obs = Math.abs(Wp - total / 2);
  let ge = 0; const N = 1 << n;
  for (let mask = 0; mask < N; mask++) { let s = 0; for (let i = 0; i < n; i++) if (mask & (1 << i)) s += ranks[i]; if (Math.abs(s - total / 2) >= obs - 1e-9) ge++; }
  return { W: Math.min(Wp, Wn), Wp, Wn, n, p: ge / N, rbc: (Wp - Wn) / (Wp + Wn) };
}
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;

// --- the three contrasts (paired on the seeds we have for all needed conditions) ---
function contrast(aMap, bMap) { // a - b
  const seeds = SEEDS.filter(s => aMap[s] != null && bMap[s] != null);
  const diffs = seeds.map(s => aMap[s] - bMap[s]);
  return { seeds, diffs, meanA: mean(seeds.map(s => aMap[s])), meanB: mean(seeds.map(s => bMap[s])),
    meanDiff: mean(diffs), pos: diffs.filter(d => d > 0).length, w: wilcoxon(diffs) };
}
const cFastVsC1 = contrast(CF, C1);   // does faster thinking alone help?
const c2VsCFast = contrast(C2, CF);   // does chat add value beyond matched thinking?
const c2VsC1    = contrast(C2, C1);   // original bundled effect

const complete = cfSeeds.length === 10;
const sig = w => w && w.p < 0.05;

// --- rule-based verdict ---
let engagement, chatBeyond, headline;
if (sig(cFastVsC1.w) && cFastVsC1.meanDiff > 0) engagement = 'Faster thinking alone helps: even silent, the high-think-rate bots beat baseline C1 significantly.';
else if (sig(cFastVsC1.w) && cFastVsC1.meanDiff < 0) engagement = 'Faster thinking alone HURTS: a content-free re-think tick interrupts more than it helps.';
else engagement = 'Faster thinking alone shows no clear effect: matched-rate silent bots are statistically indistinguishable from baseline C1.';

if (sig(c2VsCFast.w) && c2VsCFast.meanDiff > 0) chatBeyond = 'Chat adds real value BEYOND think-rate: at equal thinking, the talking bots still win. The content/context of messages matters, not just the activity.';
else chatBeyond = 'Chat adds nothing beyond matched think-rate: once silent bots think as often, they match the talkers. The advantage was engagement (busyness), not communication content.';

if (sig(c2VsCFast.w) && c2VsCFast.meanDiff > 0) headline = 'Communication helps for real: it beats a matched-think-rate control, so it is not just the busyness side effect.';
else if (sig(cFastVsC1.w) && cFastVsC1.meanDiff > 0) headline = 'C2 won mainly by thinking more, not by communicating: a silent fast control captures most of the gain.';
else headline = 'The picture is mixed: neither a pure engagement effect nor a pure communication effect cleanly explains C2. See the contrasts.';

// --- render ---
const esc = s => String(s);
const fmtP = w => w ? (w.p < 0.001 ? '<0.001' : w.p.toFixed(4)) : 'n/a';
const sign = d => (d >= 0 ? '+' : '') + Math.round(d);
const rowCells = SEEDS.map(s => {
  const cf = CF[s] != null ? CF[s] : '<span style="color:#76808b">pending</span>';
  return `<tr><td class="seed">${s}</td><td>${C1[s]}</td><td>${typeof cf === 'number' ? cf : cf}</td><td>${C2[s]}</td></tr>`;
}).join('');

function contrastCard(title, sub, c) {
  const w = c.w;
  return `<div class="cc"><div class="cct">${title}</div><p class="ccs">${sub}</p>
    <div class="ccrow"><span>mean ${Math.round(c.meanA)} vs ${Math.round(c.meanB)}</span>
    <span>diff ${sign(c.meanDiff)}</span><span>${c.pos}/${c.diffs.length} favor</span></div>
    <div class="ccstat ${sig(w) ? 'sig' : 'ns'}">Wilcoxon W=${w ? w.W : '-'} &middot; p=${fmtP(w)} &middot; effect ${w ? w.rbc.toFixed(2) : '-'} &middot; ${sig(w) ? 'SIGNIFICANT' : 'not significant'}</div></div>`;
}

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Forage: C1 vs C1fast vs C2</title><style>
:root{--bg:#0b0e11;--bg2:#11151a;--bg3:#161b22;--line:#232a32;--ink:#dfe4ea;--soft:#aab3bd;--faint:#76808b;--teal:#4fd1c5;--green:#7fd6a0;--rose:#e08a8a;--amber:#e0b15a;--mono:ui-monospace,"SF Mono",Menlo,monospace;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:16px;line-height:1.6}
.wrap{max-width:780px;margin:0 auto;padding:52px 24px 80px}
h1{font-size:1.95rem;letter-spacing:-.02em;margin:0 0 8px;font-weight:680}h2{font-size:1.2rem;margin:38px 0 12px;color:var(--teal)}
p{color:var(--soft);margin:0 0 13px;max-width:66ch}.eyebrow{font-family:var(--mono);font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:var(--teal);margin:0 0 14px}
b{color:var(--ink)}.banner{background:linear-gradient(180deg,rgba(79,209,197,.08),rgba(79,209,197,.02));border:1px solid #2b6f69;border-radius:12px;padding:18px 20px;margin:22px 0}
.banner .l{font-family:var(--mono);font-size:.7rem;letter-spacing:.16em;text-transform:uppercase;color:var(--teal);margin:0 0 8px}.banner p{margin:0;color:var(--ink);font-size:1.04rem}
.part{background:rgba(224,177,90,.08);border:1px solid #5a4a25;border-radius:10px;padding:12px 16px;margin:16px 0;color:var(--amber);font-size:.92rem;font-family:var(--mono)}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:.93rem}th,td{text-align:right;padding:9px 12px;border-bottom:1px solid var(--line)}
th:first-child,td:first-child{text-align:left}th{font-family:var(--mono);font-size:.66rem;letter-spacing:.06em;text-transform:uppercase;color:var(--faint);font-weight:500}
td{color:var(--soft);font-family:var(--mono)}td.seed{font-family:var(--sans);color:var(--ink)}
.cc{background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:12px 0}.cct{font-weight:620;color:var(--ink);margin-bottom:2px}
.ccs{margin:0 0 10px;font-size:.92rem}.ccrow{display:flex;gap:16px;flex-wrap:wrap;font-family:var(--mono);font-size:.82rem;color:var(--soft);margin-bottom:8px}
.ccstat{font-family:var(--mono);font-size:.82rem;padding:7px 11px;border-radius:7px}.ccstat.sig{color:var(--green);border:1px solid #2f5a40;background:rgba(127,214,160,.06)}
.ccstat.ns{color:var(--faint);border:1px solid var(--line)}
.verdict{background:var(--bg3);border:1px solid var(--line);border-left:3px solid var(--teal);border-radius:10px;padding:16px 18px;margin:16px 0}
.verdict .l{font-family:var(--mono);font-size:.66rem;letter-spacing:.16em;text-transform:uppercase;color:var(--teal);margin:0 0 6px}.verdict p{margin:0 0 8px;color:var(--soft)}.verdict p:last-child{margin:0}
.foot{color:var(--faint);font-size:.82rem;margin-top:44px;border-top:1px solid var(--line);padding-top:18px}
</style></head><body><div class="wrap">
<p class="eyebrow">Forage experiment / three-way report</p>
<h1>C1 vs C1fast vs C2: did communication help, or just busyness?</h1>
${complete ? '' : `<div class="part">PARTIAL: only ${cfSeeds.length}/10 C1fast runs available. Re-run after the batch completes for the full verdict.</div>`}
<div class="banner"><p class="l">Headline</p><p>${headline}</p></div>

<h2>The three conditions, paired by map</h2>
<p>C1 = slow + silent (baseline). C1fast = fast + silent (think-rate control). C2 = fast + chat. C1fast isolates the engagement effect; C2 vs C1fast isolates communication itself.</p>
<table><thead><tr><th>Seed</th><th>C1</th><th>C1fast</th><th>C2</th></tr></thead><tbody>${rowCells}</tbody></table>

<h2>The three contrasts</h2>
${contrastCard('C1fast vs C1', 'Does thinking faster alone help? (engagement effect)', cFastVsC1)}
${contrastCard('C2 vs C1fast', 'Does chat add value at EQUAL thinking? (communication itself)', c2VsCFast)}
${contrastCard('C2 vs C1 (original)', 'The bundled effect we started with (communication + engagement)', c2VsC1)}

<h2>Verdict</h2>
<div class="verdict"><p class="l">What the data says</p>
<p><b>Engagement (C1fast vs C1):</b> ${engagement}</p>
<p><b>Communication (C2 vs C1fast):</b> ${chatBeyond}</p></div>

<p class="foot">Generated ${new Date().toISOString()} by scripts/forage-report.mjs. Sources: c1-baseline-FINAL-n10.json, c2-FINAL-n10.json, C1fast per-run reports. Exact paired Wilcoxon signed-rank, n=${cFastVsC1.diffs.length} where complete.</p>
</div></body></html>`;

fs.writeFileSync(OUT, html);
console.log('wrote', OUT);
console.log('C1fast runs available:', cfSeeds.length, '/ 10');
console.log('C1fast vs C1 : meanDiff', Math.round(cFastVsC1.meanDiff), '| p', fmtP(cFastVsC1.w), '|', cFastVsC1.pos + '/' + cFastVsC1.diffs.length);
console.log('C2 vs C1fast : meanDiff', Math.round(c2VsCFast.meanDiff), '| p', fmtP(c2VsCFast.w), '|', c2VsCFast.pos + '/' + c2VsCFast.diffs.length);
console.log('C2 vs C1     : meanDiff', Math.round(c2VsC1.meanDiff), '| p', fmtP(c2VsC1.w));
