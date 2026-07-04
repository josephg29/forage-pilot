---
created: 2026-06-16
type: pre-registration
status: locked-before-data
experiment: forage C2 placebo-chat control
---

# Pre-registration: Placebo-chat control

**Locked before any placebo data is collected.** Purpose: test whether C2's benefit
comes from *relevant, contemporaneous context* or merely from the presence and rhythm
of chatter. This is a prospective test of the (post-hoc) decision-quality hypothesis.

## Hypothesis (directional)

**H_placebo:** C2 (real chat) > Placebo (irrelevant chat) on per-decision efficiency.

If the benefit of communication is the *content* (relevant context about this world),
real chat will beat placebo. If the benefit is just *presence/rhythm* of messages
(more re-thinks, social noise), they will tie.

## The Placebo condition

Identical to C2 in every respect except the relevance of *received* messages:

- Bots run the **C2 prompt** and generate chat normally (they talk, identically to C2).
- Bots are **deaf to live in-world peer chat** (`ignoreLiveChat`).
- Instead, each bot receives a **replayed stream of real C2 chat from a DIFFERENT map**
  (donor seed = the next seed in the panel, rotated by +1), injected at the donor run's
  original cadence. Each bot hears the donor's *other four* bots (mirrors C2's "hear 4
  others" volume). Real foraging language, fluent, but describing a world that is not here.

Held identical to C2: language style, message volume, arrival rhythm, chat-triggered
re-think cadence, think rate, prompt, model, seeds, duration, fleet size.
Only thing that differs: whether the received context is true for this map.

## Sample & procedure

- Same **10 screened seeds** as C1/C2 (paired design).
- 30 min, 5 bots, deepseek-v4-flash via OpenRouter, identical to C2.
- Same fresh-world wipe, clean-start guard, barren screen, abort-on-billing guard.

## Analysis plan (locked)

- **Primary outcome:** per-decision efficiency = fleet net sticks / total decisions.
- **Primary test:** paired exact Wilcoxon signed-rank, **one-sided** (H: C2 > Placebo),
  on the 10 per-seed efficiency differences. Report W, p, matched-pairs rank-biserial.
- **Secondary (descriptive):** raw yield C2 vs Placebo; Placebo vs C1fast (is irrelevant
  chat better than silence at matched rate?); Placebo vs C1.
- **Decision rule:** p < 0.05 one-sided on efficiency → relevant context confirmed as the
  active ingredient. Non-significant → benefit attributable to presence/rhythm, not content.

## Caveats fixed in advance

- n=10 is the same paired panel; underpowered but matched. This is a confirmatory test of
  one pre-specified directional hypothesis, not a fishing expedition.
- Placebo volume per bot is matched by having each bot hear the donor's other four bots;
  small residual volume differences are not corrected and are reported, not analyzed.
- No metric or test will be changed after seeing the data.
