#!/usr/bin/env node
import 'dotenv/config';  // load .env before any module reads process.env
/**
 * Stick-Foraging Experiment — C1 Pilot Runner
 *
 * Starts the Minecraft server, spawns 5 forager bots on a single server,
 * runs for RUN_DURATION_MS, measures sticks collected per bot, and writes
 * a JSONL event log + final report to data/forage-pilot/.
 *
 * Usage:  node scripts/forage-pilot.mjs [--dry-run]
 *   --dry-run   Connect bots but exit after 60 s (smoke-test the pipeline)
 */

import { spawn }        from 'node:child_process';
import crypto           from 'node:crypto';
import fs               from 'node:fs';
import fsp              from 'node:fs/promises';
import path             from 'node:path';
import { fileURLToPath } from 'node:url';

import mineflayer       from 'mineflayer';
import { Brain, SYSTEM_PROMPT } from '../src/bots/brain.js';
import { PlayerMemory } from '../src/bots/player-memory.js';
import { config }       from '../src/config.js';
import { settingsStore } from '../src/settings-store.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const __dirname     = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT  = path.resolve(__dirname, '..');
const SERVER_DIR    = path.join(PROJECT_ROOT, 'data', 'minecraft-server');
const REPORT_DIR    = path.join(PROJECT_ROOT, 'data', 'forage-pilot');
const JAVA_BIN      = process.env.JAVA_BIN
  ?? '/opt/homebrew/opt/openjdk@21/bin/java';

const DRY_RUN           = process.argv.includes('--dry-run');
// Map seed, pinned per run so terrain is controlled and reproducible. Vary it
// across replicates (and reuse the same seeds across conditions later) for a
// paired comparison that cancels terrain luck. Logged in the report.
const _seedIdx          = process.argv.indexOf('--seed');
const RUN_SEED          = _seedIdx !== -1 ? process.argv[_seedIdx + 1] : '770010';
const _labelIdx         = process.argv.indexOf('--label');
const RUN_LABEL         = _labelIdx !== -1 ? process.argv[_labelIdx + 1] : 'C1-pilot';
// Condition switch (C1 = no comms baseline, C2 = communication enabled). One
// harness, one flag: picks the prompt preamble, the peer-chat filter, and the
// re-think governor, so C2-C4 reuse the identical machinery and stay paired.
const _condIdx          = process.argv.indexOf('--condition');
const CONDITION         = _condIdx !== -1 ? process.argv[_condIdx + 1] : 'C1';
// C1 + C1fast are silent (no chat); C2+ enable chat. C1fast is the think-rate
// control: silent like C1 but with a fast idle re-think so its decisions/min
// matches C2 — isolates communication from the engagement (activity) effect.
const CHAT_ENABLED      = !CONDITION.startsWith('C1');
const RETHINK_TICK_OVERRIDE = CONDITION === 'C1fast' ? 3000 : 0;
// Placebo: bots talk like C2 but are DEAF to live peer chat; instead a feeder
// replays real chat from a DIFFERENT map (donor seed = next in panel). Tests
// whether C2's benefit is relevant context vs just the presence/rhythm of chatter.
const IS_PLACEBO        = CONDITION === 'placebo';
const CONDITION_TAG     = CONDITION === 'C1'     ? 'C1_baseline'
                        : CONDITION === 'C1fast' ? 'C1fast_engagement'
                        : CONDITION === 'C2'     ? 'C2_communication'
                        : CONDITION === 'placebo'? 'placebo_chat'
                        : CONDITION;
// Exhibition-only: let a human spectator join BEFORE the bots, in spectator
// mode (invisible to them, can't be seen by the bot clients). NOT for data runs.
const _specIdx          = process.argv.indexOf('--spectator');
const SPECTATOR         = _specIdx !== -1 ? process.argv[_specIdx + 1] : null;

// Abort guard: if the LLM key is exhausted/blocked (OpenRouter monthly limit,
// 402 insufficient credit, etc.) every bot brain-deaths and the run becomes a
// false "barren" zero. Count those errors fleet-wide and bail with exit code 42
// so the batch runner STOPS instead of silently burning the remaining runs.
const LLM_KEY_ABORT_THRESHOLD = 3;  // 402/credit errors are definitively fatal; abort fast (don't idle in backoff)
let _llmKeyErrors = 0;
const RUN_DURATION_MS   = DRY_RUN ? 60_000 : 30 * 60_000;   // 30 min full, 1 min dry
const POLL_INTERVAL_MS  = 60_000;                            // stick snapshot cadence
const SERVER_PORT       = 25565;
const BOT_VERSION       = '1.21.4';
const WORLD_BORDER_SIZE = 100;

const BOT_NAMES = ['Forager1', 'Forager2', 'Forager3', 'Forager4', 'Forager5'];

// ---------------------------------------------------------------------------
// Foraging system prompt — replaces the survival persona with a focused task.
// Keeps the identical skills/rules section from the base SYSTEM_PROMPT so all
// the anti-loop guards and pickaxe-tier rules remain in force.
// ---------------------------------------------------------------------------
// Shared task body — identical across conditions so the only thing that varies
// is the communication clause below. Holding this constant is what keeps the
// paired C1/C2 comparison clean.
const TASK_BODY = `\
You are one of five AI agents in a shared Minecraft world. Your ONLY objective is to
maximize the number of sticks in your inventory by the end of 30 minutes.

Optimal chain (memorise this and repeat it):
  1. collect_block oak_log (or any log species) — count: 4
  2. craft oak_planks (or matching planks) — count: 16   [2×2 grid, no table needed]
  3. craft stick — count: 4                              [2 planks → 4 sticks, no table]
  Then repeat from step 1.

1 log → 4 planks → 8 sticks.  Prioritise VOLUME: keep chopping then crafting, never idle.
`;

const TASK_PREAMBLE_C1 = `\
EXPERIMENT — STICK FORAGING C1 (NO COMMUNICATION):
${TASK_BODY}
COMMUNICATION RULE (C1 — STRICT):
The "say" field in EVERY response MUST be "" (empty string). No exceptions.
You must not output any text in chat under any circumstances.
Other bots are present — ignore them completely. No chatting, no following, no trading.
Stay within ${WORLD_BORDER_SIZE / 2} blocks of world centre (0, y, 0) on both axes.

`;

// C2 preamble — neutral on purpose. It grants the ability to talk and states
// that teammates can hear, but it does NOT script a coordination strategy.
// Telling them HOW to coordinate would be experimenter demand: any gain might be
// our instruction rather than the channel. Useful coordination must emerge.
const TASK_PREAMBLE_C2 = `\
EXPERIMENT — STICK FORAGING C2 (COMMUNICATION ENABLED):
${TASK_BODY}
COMMUNICATION (C2):
You share this world with the four other agents (Forager1..Forager5). You CAN speak: put
a short message in the "say" field and the others will hear it. You will also see what they
say. Use chat however you judge useful for the goal — there is no required way to talk and
no required content. Keep foraging while you do; do not just stand around talking.
Stay within ${WORLD_BORDER_SIZE / 2} blocks of world centre (0, y, 0) on both axes.

`;

// Replace the first paragraph of SYSTEM_PROMPT (the "playing alone" opener)
// with the foraging task header, then keep everything from the skills list on.
const SKILLS_SECTION_START = '\nAvailable skills';
const skillsIdx = SYSTEM_PROMPT.indexOf(SKILLS_SECTION_START);
if (skillsIdx === -1) throw new Error('Could not find skills section in SYSTEM_PROMPT');
const TASK_PREAMBLE  = CHAT_ENABLED ? TASK_PREAMBLE_C2 : TASK_PREAMBLE_C1;
const FORAGING_PROMPT = TASK_PREAMBLE + SYSTEM_PROMPT.slice(skillsIdx);

// ---------------------------------------------------------------------------
// Offline-mode UUID — Paper/Spigot assigns these deterministically in offline
// mode via MD5("OfflinePlayer:<name>") with version-3 and variant-2 bits set.
// ---------------------------------------------------------------------------
function offlineUUID(name) {
  const buf = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  buf[6] = (buf[6] & 0x0f) | 0x30;  // version 3
  buf[8] = (buf[8] & 0x3f) | 0x80;  // variant 2
  const h = buf.toString('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
await fsp.mkdir(REPORT_DIR, { recursive: true });
const runId     = new Date().toISOString().replace(/[:.]/g, '-');
const logPath   = path.join(REPORT_DIR, `pilot-${runId}.jsonl`);
const logStream = fs.createWriteStream(logPath, { flags: 'a' });

function logEvent(type, data) {
  const entry = { ts: new Date().toISOString(), type, ...data };
  logStream.write(JSON.stringify(entry) + '\n');
  return entry;
}

function say(msg) {
  const ts = new Date().toLocaleTimeString();
  console.log(`[${ts}] ${msg}`);
}

// ---------------------------------------------------------------------------
// Count sticks and stick-equivalents (logs×8, planks×2) in a bot's inventory
// ---------------------------------------------------------------------------
function inventorySnapshot(mfBot) {
  const counts = {};
  if (!mfBot?.inventory) return counts;
  for (const item of mfBot.inventory.items()) {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

function sticksEq(inv) {
  const sticks   = inv['stick'] ?? 0;
  const planks   = Object.entries(inv)
    .filter(([k]) => k.endsWith('_planks'))
    .reduce((s, [, v]) => s + v, 0);
  const logs     = Object.entries(inv)
    .filter(([k]) => k.endsWith('_log'))
    .reduce((s, [, v]) => s + v, 0);
  return sticks + planks * 2 + logs * 8;  // stick-equivalent total
}

// ---------------------------------------------------------------------------
// Equity dispersion — coefficient of variation + Gini over per-bot yields.
// Quantifies "one bot did everything" (the pilot's 69%-from-one-bot problem)
// instead of letting it hide inside the fleet total.
// ---------------------------------------------------------------------------
function dispersion(values) {
  const n = values.length;
  if (n === 0) return { mean: 0, sd: 0, cv: 0, gini: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd   = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const cv   = mean !== 0 ? sd / mean : 0;
  const v    = values.map(x => Math.max(0, x));   // clamp negatives for Gini
  const sum  = v.reduce((a, b) => a + b, 0);
  let gini = 0;
  if (sum > 0) {
    let absdiff = 0;
    for (const a of v) for (const b of v) absdiff += Math.abs(a - b);
    gini = absdiff / (2 * n * sum);
  }
  return {
    mean: Math.round(mean * 100) / 100,
    sd:   Math.round(sd * 100) / 100,
    cv:   Math.round(cv * 1000) / 1000,
    gini: Math.round(gini * 1000) / 1000,
  };
}

// ---------------------------------------------------------------------------
// Fresh-world reset — wipe the world dirs and pin the seed before the server
// starts, so every run begins on identical, undepleted terrain with EMPTY
// player inventories. Fixes two pilot bugs at once: (1) bots starving because
// a prior experiment had thinned the trees, and (2) bots starting with sticks
// already in hand (Minecraft persists inventory in world/playerdata).
// ---------------------------------------------------------------------------
async function prepWorld() {
  for (const dir of ['world', 'world_nether', 'world_the_end']) {
    await fsp.rm(path.join(SERVER_DIR, dir), { recursive: true, force: true });
  }
  const propsPath = path.join(SERVER_DIR, 'server.properties');
  let props = await fsp.readFile(propsPath, 'utf8');
  props = props.replace(/^level-seed=.*$/m, `level-seed=${RUN_SEED}`);
  await fsp.writeFile(propsPath, props);
  say(`World reset; seed pinned to ${RUN_SEED}`);
}

// ---------------------------------------------------------------------------
// Step 1 — Op the forager bots so the first one can issue /worldborder
// ---------------------------------------------------------------------------
async function setupOps() {
  const opsPath = path.join(SERVER_DIR, 'ops.json');
  let existing = [];
  try { existing = JSON.parse(await fsp.readFile(opsPath, 'utf8')); } catch { /* empty */ }
  const existingNames = new Set(existing.map(o => o.name));
  const toAdd = BOT_NAMES
    .filter(n => !existingNames.has(n))
    .map(n => ({ uuid: offlineUUID(n), name: n, level: 4, bypassesPlayerLimit: false }));
  if (toAdd.length) {
    await fsp.writeFile(opsPath, JSON.stringify([...existing, ...toAdd], null, 2));
    say(`Added ${toAdd.map(o => o.name).join(', ')} to ops.json`);
  }
}

// ---------------------------------------------------------------------------
// Step 2 — Start the Minecraft server, wait for "Done", set world border
// ---------------------------------------------------------------------------
function startServer() {
  return new Promise((resolve, reject) => {
    say('Starting Minecraft server...');
    const proc = spawn(
      JAVA_BIN,
      ['-Xmx2G', '-Xms512M', '-jar', 'server.jar', 'nogui'],
      { cwd: SERVER_DIR, env: { ...process.env, PATH: `${path.dirname(JAVA_BIN)}:${process.env.PATH}` } }
    );

    let ready = false;
    const readyTimer = setTimeout(() => {
      if (!ready) reject(new Error('Server did not start within 120 s'));
    }, 120_000);

    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      process.stdout.write(`[server] ${text}`);
      if (!ready && text.includes('Done (')) {
        ready = true;
        clearTimeout(readyTimer);
        // Give Paper one extra second to fully wire up before accepting commands
        setTimeout(() => {
          proc.stdin.write(`worldborder set ${WORLD_BORDER_SIZE}\n`);
          proc.stdin.write(`worldborder center 0 0\n`);
          // Safe-spawn guards: a bot fall death zeroed Forager3 in the pilot.
          // fallDamage off + keepInventory on make a stray death impossible AND
          // harmless, so deaths can never again contaminate the yield measure.
          proc.stdin.write(`difficulty peaceful\n`);
          proc.stdin.write(`gamerule fallDamage false\n`);
          proc.stdin.write(`gamerule keepInventory true\n`);
          proc.stdin.write(`gamerule mobGriefing false\n`);
          say(`World border set to ${WORLD_BORDER_SIZE}×${WORLD_BORDER_SIZE} centred on (0,0); safe-spawn gamerules applied`);
          resolve(proc);
        }, 1000);
      }
    });
    proc.stderr.on('data', (chunk) => process.stderr.write(`[server:err] ${chunk}`));
    proc.on('exit', (code) => {
      if (!ready) reject(new Error(`Server exited early (code ${code})`));
    });
  });
}

// ---------------------------------------------------------------------------
// Wait for a named player to join, by watching the server console for the
// vanilla "<name> joined the game" line. Used by the exhibition spectator gate.
// ---------------------------------------------------------------------------
function waitForJoin(proc, username, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      if (chunk.toString().includes(`${username} joined the game`)) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      proc.stdout.off('data', onData);
      reject(new Error('join timeout'));
    }, timeoutMs);
    proc.stdout.on('data', onData);
  });
}

// ---------------------------------------------------------------------------
// Placebo: load a chat stream from a DIFFERENT map's C2 run (donor = next seed
// in the panel) and replay it onto each bot at the donor's original cadence.
// ---------------------------------------------------------------------------
async function loadDonorChat(targetSeed) {
  let panel, c2;
  try { panel = JSON.parse(await fsp.readFile(path.join(REPORT_DIR, 'seeds.json'), 'utf8')); } catch { return null; }
  try { c2 = JSON.parse(await fsp.readFile(path.join(REPORT_DIR, 'c2-FINAL-n10.json'), 'utf8')); } catch { return null; }
  const idx = panel.indexOf(Number(targetSeed));
  const donorSeed = panel[(idx + 1) % panel.length];
  const run = c2.per_run.find(r => Number(r.seed) === Number(donorSeed));
  if (!run) return null;
  let lines;
  try { lines = (await fsp.readFile(path.join(REPORT_DIR, `pilot-${run.run_id}.jsonl`), 'utf8')).split('\n'); } catch { return null; }
  const msgs = []; let t0 = null;
  for (const line of lines) {
    if (!line) continue; let e; try { e = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(e.ts); if (t0 === null) t0 = ts;
    if (e.type === 'chat' && e.dir === 'out' && e.text) msgs.push({ from: e.bot, text: e.text, elapsedMs: ts - t0 });
  }
  msgs.sort((a, b) => a.elapsedMs - b.elapsedMs);
  return { donorSeed, msgs };
}

function startPlaceboFeeder(foragers, donor, startMs) {
  let i = 0;
  const timer = setInterval(() => {
    const now = Date.now() - startMs;
    while (i < donor.msgs.length && donor.msgs[i].elapsedMs <= now) {
      const m = donor.msgs[i++];
      for (const f of foragers) {
        if (f.name === m.from) continue;   // each bot hears the donor's OTHER four bots (mirrors C2)
        try { f.brain.injectChat(m.from, m.text); } catch { /* noop */ }
        logEvent('chat', { dir: 'in', bot: f.name, from: m.from, text: m.text, placebo: true });
      }
    }
    if (i >= donor.msgs.length) clearInterval(timer);
  }, 400);
  return timer;
}

// ---------------------------------------------------------------------------
// Step 3 — Spawn a single forager bot (mineflayer + Brain + PlayerMemory)
// ---------------------------------------------------------------------------
async function spawnForager(name, serverProc) {
  const botId = name.toLowerCase();

  // Fresh memory directory per run (no cross-contamination between conditions)
  const memDir = path.join(REPORT_DIR, `memory-${runId}`);
  await fsp.mkdir(memDir, { recursive: true });

  const memory = new PlayerMemory(botId, {
    persona: `${name}, a stick-foraging agent competing to collect the most sticks in 30 minutes`,
    dataDir: memDir,
  });
  await memory.load();

  const mf = mineflayer.createBot({
    host: '127.0.0.1',
    port: SERVER_PORT,
    username: name,
    auth: 'offline',
    version: BOT_VERSION,
  });

  await new Promise((resolve, reject) => {
    const cleanup = () => { mf.removeListener('spawn', resolve); mf.removeListener('error', reject); };
    mf.once('spawn', () => { cleanup(); resolve(); });
    mf.once('error', (e) => { cleanup(); reject(e); });
    setTimeout(() => { cleanup(); reject(new Error(`${name}: spawn timeout`)); }, 30_000);
  });

  say(`${name} spawned at ${JSON.stringify(mf.entity?.position)}`);

  // True t=0 baseline — captured BEFORE brain.start() so a fast but legitimate
  // craft during the ~10 s staggered spawn window can't masquerade as a dirty
  // start (BUG: t=0 false-positive — early bots on wood-at-spawn seeds crafted a
  // stick before the old post-spawn snapshot was taken). A freshly wiped world
  // spawns with an empty inventory; any wood-chain items here mean stale
  // playerdata survived the wipe, which is the real contamination this guards.
  await new Promise(r => setTimeout(r, 500));  // let inventory packets arrive
  const startInv     = inventorySnapshot(mf);
  const startSticks  = startInv['stick'] ?? 0;
  const startStickEq = sticksEq(startInv);

  // First bot sets the world border (it's op'd)
  if (name === BOT_NAMES[0]) {
    setTimeout(() => {
      try {
        mf.chat(`/worldborder set ${WORLD_BORDER_SIZE}`);
        mf.chat(`/worldborder center 0 0`);
      } catch { /* noop */ }
    }, 2000);
  }

  const brain = new Brain(mf, {
    memory,
    systemPromptOverride: FORAGING_PROMPT,
    // C2+ governor: coalesce chat-triggered re-thinks so 5 talking bots can't
    // storm the shared LLM budget. 0 in C1 keeps the baseline byte-identical.
    chatRethinkGapMs: CHAT_ENABLED ? 3000 : 0,
    // C1fast think-rate control: silent forced re-think every 3s, mirroring C2's
    // chat cadence. 0 (off) for C1/C2 — their behaviour is unchanged.
    rethinkTickMs: RETHINK_TICK_OVERRIDE,
    // Placebo: deaf to live peer chat; the feeder injects donor chat instead.
    ignoreLiveChat: IS_PLACEBO,
    onDecision: (d) => {
      logEvent('decision', { bot: name, skill: d.action?.type, goal: d.memory?.current_goal });
      // Log what the bot SAID (outbound chat). In C2 chat is the independent
      // variable, so it must be on the tape for post-hoc coordination scoring.
      if (CHAT_ENABLED && d.say && String(d.say).trim()) {
        logEvent('chat', { dir: 'out', bot: name, text: String(d.say).trim() });
      }
    },
    onEvent: (e) => {
      // C1: drop peer chat so it never reaches memory/context. (chat_in carries
      // the speaker in e.data.from; the old e.type==='chat'/e.username check never
      // matched the real event shape, so this also fixes that latent no-op.)
      if (!CHAT_ENABLED && e.type === 'chat_in' && BOT_NAMES.includes(e.data?.from)) return;
      // Log heard chat too, so volume/latency can be reconstructed offline.
      if (CHAT_ENABLED && e.type === 'chat_in') {
        logEvent('chat', { dir: 'in', bot: name, from: e.data?.from, text: e.data?.text });
      }
      try { memory.handleEvent(e); } catch { /* noop */ }
    },
    onError: (e) => {
      say(`[${name}] brain error: ${e.message}`);
      // Fatal billing errors only (out of credit / key cap). Deliberately NOT
      // matching bare "exceeded"/429 so a transient rate-limit can't false-abort.
      if (/key limit|monthly limit|insufficient|payment required|402|out of credits/i.test(e.message)) {
        if (++_llmKeyErrors >= LLM_KEY_ABORT_THRESHOLD) {
          say('*** ABORT: LLM key exhausted/blocked — this run is invalid. Stopping run + batch (exit 42). ***');
          try { serverProc.stdin.write('stop\n'); } catch { /* noop */ }
          setTimeout(() => process.exit(42), 1500);
        }
      }
    },
  });

  brain.start();
  say(`${name} brain started`);

  return { name, mf, brain, memory, start: { inv: startInv, sticks: startSticks, stickEq: startStickEq } };
}

// ---------------------------------------------------------------------------
// Step 4 — Run the experiment loop
// ---------------------------------------------------------------------------
async function runExperiment() {
  await prepWorld();
  await setupOps();
  const serverProc = await startServer();

  // Exhibition spectator gate: op the human, wait for them to JOIN (so the bots
  // don't yet exist to see them in survival), flip them to spectator, THEN spawn
  // the foragers. Spectator players aren't sent to the bot clients, so they stay
  // invisible. NOT for data runs — a human in chat would be heard by the fleet.
  if (SPECTATOR) {
    try { serverProc.stdin.write(`op ${SPECTATOR}\n`); } catch { /* noop */ }
    say(`\n>>> SPECTATOR: open Minecraft Java 1.21.4, Multiplayer, connect to 127.0.0.1:${SERVER_PORT}`);
    say(`>>> as username "${SPECTATOR}". Waiting for you to join before the bots spawn...\n`);
    try {
      await waitForJoin(serverProc, SPECTATOR);
      try { serverProc.stdin.write(`gamemode spectator ${SPECTATOR}\n`); } catch { /* noop */ }
      say(`${SPECTATOR} joined and set to spectator. Spawning foragers now.`);
    } catch (e) {
      say(`Spectator did not join (${e.message}); continuing without one.`);
    }
  }

  logEvent('experiment_start', {
    condition: CONDITION_TAG,
    label: RUN_LABEL,
    seed: RUN_SEED,
    bots: BOT_NAMES,
    durationMs: RUN_DURATION_MS,
    worldBorder: WORLD_BORDER_SIZE,
    dryRun: DRY_RUN,
    spectator: SPECTATOR ?? null,
  });
  say(`\n=== PILOT START — ${CONDITION_TAG} — ${DRY_RUN ? 'DRY RUN (60 s)' : '30-MINUTE RUN'} ===\n`);

  // Spawn all 5 bots (staggered 2 s apart to avoid join flood)
  const foragers = [];
  for (const name of BOT_NAMES) {
    try {
      const f = await spawnForager(name, serverProc);
      foragers.push(f);
    } catch (err) {
      say(`ERROR spawning ${name}: ${err.message}`);
    }
    await new Promise(r => setTimeout(r, 2000));
  }

  say(`\n${foragers.length}/${BOT_NAMES.length} bots connected. Experiment running...\n`);

  // Stick-count polling
  const snapshots = [];  // [{ts, bots: {name: {sticks, stickEq, inv}}}]
  const startMs = Date.now();

  // Placebo: begin replaying donor chat from a different map onto the fleet.
  let placeboTimer = null;
  if (IS_PLACEBO) {
    const donor = await loadDonorChat(RUN_SEED);
    if (donor && donor.msgs.length) {
      logEvent('placebo_donor', { donorSeed: donor.donorSeed, messages: donor.msgs.length });
      say(`Placebo: replaying ${donor.msgs.length} messages from donor seed ${donor.donorSeed}`);
      placeboTimer = startPlaceboFeeder(foragers, donor, startMs);
    } else {
      say('*** WARNING: placebo donor chat empty — bots will hear nothing! ***');
    }
  }

  const pollTick = () => {
    const elapsedS = Math.round((Date.now() - startMs) / 1000);
    const botSnaps = {};
    for (const { name, mf } of foragers) {
      const inv     = inventorySnapshot(mf);
      const sticks  = inv['stick'] ?? 0;
      const stickEq = sticksEq(inv);
      // Per-bot position each snapshot — enables spatial-spread + redundancy
      // mechanism measures offline (every 60s, cheap). null if not yet synced.
      const p = mf.entity?.position;
      const pos = (p && Number.isFinite(p.x)) ? [Math.round(p.x), Math.round(p.y), Math.round(p.z)] : null;
      botSnaps[name] = { sticks, stickEq, inv, pos };
    }
    const fleetSticks  = Object.values(botSnaps).reduce((s, b) => s + b.sticks,  0);
    const fleetStickEq = Object.values(botSnaps).reduce((s, b) => s + b.stickEq, 0);
    const snap = { ts: new Date().toISOString(), elapsedS, bots: botSnaps, fleetSticks, fleetStickEq };
    snapshots.push(snap);
    logEvent('snapshot', snap);
    say(`t+${String(Math.round(elapsedS/60)).padStart(2,'0')}m | fleet sticks=${fleetSticks} (eq=${fleetStickEq}) | ${
      Object.entries(botSnaps).map(([n,b]) => `${n.replace('Forager','')}:${b.sticks}`).join(' ')
    }`);
  };

  // First snapshot immediately
  pollTick();

  const pollInterval = setInterval(pollTick, POLL_INTERVAL_MS);

  // Wait for run to complete
  await new Promise(r => setTimeout(r, RUN_DURATION_MS));
  clearInterval(pollInterval);
  if (placeboTimer) clearInterval(placeboTimer);
  pollTick();  // final snapshot

  // ---------------------------------------------------------------------------
  // Cleanup & report
  // ---------------------------------------------------------------------------
  say('\n=== RUN COMPLETE — shutting down bots ===\n');
  for (const { name, brain, mf } of foragers) {
    try { brain.stop(); } catch { /* noop */ }
    try { mf.quit('experiment complete'); } catch { /* noop */ }
  }

  // Give bots 3 s to disconnect gracefully, then kill server
  await new Promise(r => setTimeout(r, 3000));
  try { serverProc.stdin.write('stop\n'); } catch { /* noop */ }
  await new Promise(r => setTimeout(r, 5000));
  try { serverProc.kill(); } catch { /* noop */ }

  // Build final report
  const final = snapshots.at(-1);
  // True t=0 baseline = inventory captured at each bot's spawn, BEFORE its brain
  // ran (see spawnForager). Using this instead of the first poll snapshot is what
  // fixes the dirty-start false-positive: a stick legitimately crafted during the
  // staggered spawn window is now counted as yield, not contamination.
  const startByName       = Object.fromEntries(foragers.map(f => [f.name, f.start]));
  const fleetStartSticks  = foragers.reduce((s, f) => s + (f.start?.sticks  ?? 0), 0);
  const fleetStartStickEq = foragers.reduce((s, f) => s + (f.start?.stickEq ?? 0), 0);
  const report = {
    run_id:     runId,
    condition:  CONDITION_TAG,
    label:      RUN_LABEL,
    seed:       RUN_SEED,
    dry_run:    DRY_RUN,
    started_at: new Date(startMs).toISOString(),
    ended_at:   new Date().toISOString(),
    duration_s: Math.round((Date.now() - startMs) / 1000),
    fleet_sticks_final:    final?.fleetSticks  ?? 0,
    fleet_stickEq_final:   final?.fleetStickEq ?? 0,
    fleet_sticks_net:      (final?.fleetSticks ?? 0) - fleetStartSticks,
    per_bot: BOT_NAMES.map(name => ({
      name,
      sticks_final:  final?.bots[name]?.sticks  ?? 0,
      stickEq_final: final?.bots[name]?.stickEq ?? 0,
      sticks_net:    (final?.bots[name]?.sticks ?? 0) - (startByName[name]?.sticks ?? 0),
    })),
    snapshots,
  };
  // Equity over per-bot net yield — surfaces the "one bot did 69%" lopsidedness
  // as a number (CV + Gini) instead of burying it in the fleet total.
  report.equity = dispersion(report.per_bot.map(b => b.sticks_net));

  // Clean-start guard: a freshly wiped world spawns every bot empty. We test the
  // TRUE spawn-instant inventory (pre-brain), so the guard fires only on real
  // contamination — stale playerdata surviving the wipe (the pilot's dirty
  // 96-stick baseline) — and never on a fast first-tick craft. stickEq catches
  // logs/planks/sticks alike, the only items that would distort the yield measure.
  report.fleet_sticks_start   = fleetStartSticks;
  report.fleet_stickEq_start  = fleetStartStickEq;
  report.clean_start          = fleetStartStickEq === 0;
  if (!report.clean_start) {
    say(`*** WARNING: DIRTY START — fleet held ${fleetStartStickEq} stick-equiv at spawn (pre-brain). ***`);
    say(`*** World wipe failed; stale playerdata carried over. This run must be discarded. ***`);
  }

  // Forageable-terrain flag: did any bot ever obtain wood (log/plank/stick) at
  // any snapshot? Some seeds spawn the fleet in treeless terrain (desert, ocean,
  // bare plains) where the log->plank->stick chain can never start, yielding a
  // structural zero that measures the biome, not coordination. Flag barren seeds
  // so they are visible and can be screened out instead of polluting the mean.
  const hasWood = (inv) => Object.keys(inv || {}).some(k => k.endsWith('_log') || k.endsWith('_planks') || k === 'stick');
  report.forageable = snapshots.some(s => Object.values(s.bots).some(b => hasWood(b.inv)));
  if (!report.forageable) {
    say('*** NOTE: BARREN TERRAIN — no bot ever obtained wood. Seed likely treeless; not a coordination result. ***');
  }

  const reportPath = path.join(REPORT_DIR, `pilot-${runId}-report.json`);
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2));
  logEvent('experiment_end', report);
  logStream.end();

  // Print summary table
  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║            STICK FORAGING PILOT — RESULTS            ║');
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log(`║  Condition: ${CONDITION_TAG.padEnd(41)}║`);
  console.log(`║  Duration:  ${String(Math.round(report.duration_s/60)).padEnd(3)} minutes${' '.repeat(37)}║`);
  console.log(`║  Fleet sticks collected: ${String(report.fleet_sticks_net).padEnd(27)}║`);
  console.log('╠══════════════════════════════════════════════════════╣');
  for (const b of report.per_bot) {
    const line = `  ${b.name.padEnd(12)} sticks: ${String(b.sticks_final).padStart(4)}  (net +${b.sticks_net})`;
    console.log(`║${line.padEnd(54)}║`);
  }
  console.log('╠══════════════════════════════════════════════════════╣');
  console.log(`║  Report: ${reportPath.slice(-44).padEnd(44)}║`);
  console.log('╚══════════════════════════════════════════════════════╝\n');

  process.exit(0);
}

runExperiment().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
