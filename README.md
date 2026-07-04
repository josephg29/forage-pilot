# Forage Pilot — Multi-Agent LLM Foraging Experiment

Data, harness, and analysis for the controlled experiment reported in
**"The Medium, Not the Message"** (Gannon, 2026).

## What's here

```
data/
  c1-baseline-FINAL-n10.json     C1 silent baseline (n=10)
  c1fast-FINAL-n10.json          C1fast rate-matched silent (n=10)
  c2-FINAL-n10.json              C2 inter-agent chat (n=10)
  placebo-FINAL-n10.json         Placebo: wrong-map chat (n=10)
  seeds.json                     Screened seed panel (10 seeds)
scripts/
  forage-pilot.mjs               Main experiment harness
  forage-report.mjs              Analysis and report generation
  forage-coordination.mjs        Coordination-content mediation analysis
  screen-seeds.mjs               Seed panel screening
prereg-placebo.md                Pre-registration for the placebo condition (A2)
```

## How to reproduce

The experiment runs on the agent fleet at [josephg29/warden](https://github.com/josephg29/warden).

```bash
# 1. Set up the fleet (see warden repo)
cd warden && npm install && npm run setup

# 2. Screen seeds
node scripts/screen-seeds.mjs

# 3. Run a condition (example: C2 chat)
node scripts/forage-pilot.mjs --condition C2 --label C2-run1

# 4. Generate the report
node scripts/forage-report.mjs
```

## Data format

Each `*-FINAL-n10.json` file contains per-seed fleet yield (net sticks at run end)
and per-bot breakdowns across 10 matched seeds.

## License

MIT
