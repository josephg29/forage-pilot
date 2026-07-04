#!/usr/bin/env node
import 'dotenv/config';
/**
 * Route A mechanism analysis: classify C2 outbound chat into
 *   A = actionable coordination (location/coords for others, division of labor,
 *       resource claim/yield, a finding others can act on)
 *   N = self-narration (own action, no info others can use)
 *   S = social / noise (ack, encouragement, filler)
 * Coordination % = A / (A+N+S), share-based. Then mediation: Spearman of
 * coordination% vs per-seed yield gain (C2 - C1). Intent-only (does not check uptake).
 *
 * Samples SAMPLE_PER_RUN messages per run, spread evenly across the timeline,
 * so a 30-min run is represented start to finish without classifying all 22k.
 */
import fs from 'node:fs';
import path from 'node:path';
import OpenAI from 'openai';

const dir = 'data/forage-pilot';
const SAMPLE_PER_RUN = 200;
const BATCH = 40;
const client = new OpenAI({ apiKey: process.env.OPENROUTER_API_KEY, baseURL: 'https://openrouter.ai/api/v1' });
const MODEL = process.env.OPENROUTER_MODEL ?? 'deepseek/deepseek-v4-flash';

const RUBRIC = `Classify each Minecraft bot chat message by how useful it is for COORDINATING five bots foraging wood. Reply ONLY with a JSON object mapping each number to one letter:
A = actionable coordination: gives teammates something to ACT ON — a specific location/coordinates to go to or avoid, a division of labor ("I'll take north, you take south"), a resource claim or yield ("this tree's mine, take the next"), or a finding others can use to change where they go.
N = self-narration: describes the speaker's own action with no info others can use ("chopping now", "heading to logs", "crafting planks"). Saying "let's both chop these" or converging on the same spot is N, not A.
S = social/noise: acknowledgement, encouragement, filler ("nice!", "good luck", "got 4 sticks").
Example: {"1":"A","2":"N","3":"S"}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function classifyBatch(msgs) {
  const numbered = msgs.map((m, i) => `${i + 1}. ${m.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await client.chat.completions.create({
        model: MODEL, temperature: 0, max_tokens: 1500,
        messages: [{ role: 'system', content: RUBRIC }, { role: 'user', content: numbered }],
      });
      let raw = res.choices[0]?.message?.content?.trim() ?? '{}';
      raw = raw.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      const obj = JSON.parse(raw);
      return msgs.map((_, i) => (obj[i + 1] || 'S').toUpperCase());
    } catch (e) {
      if (attempt === 2) { console.error('batch failed:', e.message); return msgs.map(() => 'S'); }
      await sleep(800 * (attempt + 1));
    }
  }
}

function sample(arr, n) {
  if (arr.length <= n) return arr;
  const step = arr.length / n;
  return Array.from({ length: n }, (_, i) => arr[Math.floor(i * step)]);
}

function spearman(a, b) {
  const n = a.length;
  const rk = (x) => { const s = x.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]); const r = Array(n);
    for (let i = 0; i < n;) { let j = i; while (j < n && s[j][0] === s[i][0]) j++; const m = (i + 1 + j) / 2; for (let k = i; k < j; k++) r[s[k][1]] = m; i = j; } return r; };
  const ra = rk(a), rb = rk(b); const mean = (z) => z.reduce((x, y) => x + y, 0) / n; const ma = mean(ra), mb = mean(rb);
  let num = 0, da = 0, db = 0; for (let i = 0; i < n; i++) { num += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
  return num / Math.sqrt(da * db);
}

const c2 = JSON.parse(fs.readFileSync(path.join(dir, 'c2-FINAL-n10.json')));
const rows = [];
const examples = { A: [], N: [], S: [] };

for (const r of c2.per_run) {
  const jf = path.join(dir, `pilot-${r.run_id}.jsonl`);
  if (!fs.existsSync(jf)) { rows.push({ seed: r.seed, diff: r.diff, err: 'no jsonl' }); continue; }
  const out = [];
  for (const line of fs.readFileSync(jf, 'utf8').split('\n')) {
    if (!line) continue; let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'chat' && e.dir === 'out' && e.text) out.push(e.text.trim());
  }
  const samp = sample(out, SAMPLE_PER_RUN);
  const labels = [];
  for (let i = 0; i < samp.length; i += BATCH) {
    const chunk = samp.slice(i, i + BATCH);
    labels.push(...await classifyBatch(chunk));
  }
  const cnt = { A: 0, N: 0, S: 0 };
  labels.forEach((l, i) => { const b = ['A', 'N', 'S'].includes(l) ? l : 'S'; cnt[b]++; if (examples[b].length < 5 && r.seed !== 770101) examples[b].push(samp[i]); });
  const tot = cnt.A + cnt.N + cnt.S;
  rows.push({ seed: r.seed, diff: r.diff, c2: r.c2_net, n: tot,
    coordPct: Math.round(100 * cnt.A / tot), narrPct: Math.round(100 * cnt.N / tot), socPct: Math.round(100 * cnt.S / tot),
    A: cnt.A, N: cnt.N, S: cnt.S });
  console.error(`done ${r.seed}: coord ${rows.at(-1).coordPct}% (n=${tot})`);
}

console.log('\nseed     gain   coord%  narr%  social%   (n)');
for (const r of rows) {
  if (r.err) { console.log(String(r.seed).padEnd(8), 'ERR', r.err); continue; }
  console.log(String(r.seed).padEnd(8), String(r.diff).padStart(5), '  ', String(r.coordPct).padStart(3) + '%', '  ' + String(r.narrPct).padStart(3) + '%', '  ' + String(r.socPct).padStart(3) + '%', '   ' + r.n);
}
const valid = rows.filter((r) => !r.err);
const rho = spearman(valid.map((r) => r.coordPct), valid.map((r) => r.diff));
console.log('\n=== MEDIATION ===');
console.log('Spearman(actionable-coordination%, yield gain), n=' + valid.length + ':', rho.toFixed(3));
const loss = rows.find((r) => r.seed === 770101);
console.log('\n770101 (the loss):', JSON.stringify(loss));
console.log('\nexample messages by bucket:');
for (const b of ['A', 'N', 'S']) { console.log(` ${b}:`); examples[b].forEach((m) => console.log('   - ' + m.slice(0, 90))); }

fs.writeFileSync(path.join(dir, 'c2-coordination-mediation.json'),
  JSON.stringify({ method: 'LLM 3-way (A/N/S), share-based, sample ' + SAMPLE_PER_RUN + '/run, intent-only', model: MODEL, spearman_coord_vs_gain: Math.round(rho * 1000) / 1000, per_run: rows }, null, 2));
console.log('\nwrote c2-coordination-mediation.json');
