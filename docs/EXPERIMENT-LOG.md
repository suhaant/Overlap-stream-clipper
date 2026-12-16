# What each experiment taught us

One entry per experiment from [EXPERIMENTS.md](EXPERIMENTS.md), written when it
finishes, whatever it showed. A null gets the same space as a win — the point
of this file is that we stop re-running things we have already ruled out, and
that we can see at a glance which ideas are spent.

The full write-up of each lives in [FINDINGS.md](FINDINGS.md). This file is the
index and the verdict, not the detail.

## Scoreboard

| # | experiment | date | verdict | effect on precision@6/h |
| --- | --- | --- | --- | --- |
| — | Video scene score, 1 frame / 5s | 2026-12-10 | **null** | AUC 0.5006 — a coin |
| — | Audio loudness statistics | 2026-12-11 | **null** | AUC 0.5020 — a coin |
| 3 | Sequence memory (logreg) | 2026-12-14 | **null** | flat; all 8 intervals span zero |
| 1 | Hard negatives (rate) | 2026-12-15 | **negative** | -0.034 [-0.055, -0.016] covered |
| 1b | Hard negatives (convergence) | 2026-12-15 | **null** | best arm indistinguishable from flat |
| 2 | Per-channel adaptation | — | not started | — |
| 3b | Sequence memory, contiguous runs | 2026-12-15 | **underpowered** | untestable: 12.5% of rows survive |
| 4 | Refractory ablation | 2026-12-15 | **45s matched, not beaten** | flat 10s-180s; 0s costs 3.5x |
| 5 | Drop 13 derived columns | — | not started | — |
| 6 | Learned audio representation | — | blocked on audio | — |
| 7 | Streamer transcription | — | blocked on audio | — |

Nothing has moved detection yet. The shipped model is still chat volume and
agreement only, the same 15 features in `data/model.json`, unchanged since
25 November.

---

## Video scene score — null (2026-12-10)

**Tried.** A scene-change score over frames sampled at one per five seconds,
joined onto labelled windows.

**Result.** AUC 0.5006. A coin.

**What it taught us.** The failure was the sampling, not the modality. Nobody
in the literature uses sampled stills: the published video work uses dense
optical flow between consecutive frames, plus OCR on fixed HUD regions for
killfeeds and scoreboards. The OCR line is the highest-precision video signal
published and is useless to us — it needs a known game HUD, and these are
react streams. Optical flow is game-agnostic but needs the video, not the
frame fleet, which makes it the most expensive thing on the list.

**Spent?** The frame-fleet approach is spent. Optical flow is untested and
remains open.

## Audio loudness statistics — null (2026-12-11)

**Tried.** Loudness descriptors over the window — the same family of summary
statistics the sports-audio literature uses.

**Result.** AUC 0.5020. A coin. An apparent early gain turned out to be a
small-sample artefact that vanished when the thin channels got deeper.

**What it taught us.** Two things, and the second matters more. First, this is
the *published* null: a 320-video, 8-sport study ran the same analysis and
found 1.5 dB of mean separation with substantially overlapping distributions.
Second, the same study's frozen audio embeddings scored 41.79 mAP against
37.99 for its vision model — so audio as a modality is not what failed here,
summary statistics are.

**Spent?** Loudness descriptors are spent, twice over. A learned
representation is experiment 6.

## Sequence memory over the window sequence — null (2026-12-14)

**Tried.** Three arms against the shipped model — base, score history, feature
history — leave-one-channel-out, re-fit per fold, nested so stage 1 never saw
the held-out channel. 640,431 scored rows, 22 channels, 876 scored events.

**Result.** On the 8 channels deep enough to measure:

| arm | P@6/h | recall | AP | AUC |
| --- | --- | --- | --- | --- |
| base | 0.0431 | 0.643 | 0.0312 | 0.658 |
| scoreHistory | 0.0402 | 0.622 | 0.0296 | 0.662 |
| featureHistory | 0.0430 | 0.649 | 0.0308 | 0.650 |

All eight paired intervals span zero. The only surviving effect is +0.026 AUC
[+0.006, +0.045] for the score-history stacker across all 22 channels, which
does not appear on the 8 and does not reach precision, recall or AP.

**What it taught us.** Three things.

The information is not linearly recoverable from a score trajectory. This is a
null about *logistic-regression* memory; the published +8.2 mAP used a GRU, so
it neither confirms nor contradicts a recurrent model.

A better AUC with flat precision is a real pattern, not a contradiction: AUC is
an average over the whole ranking and the product only ever sees the top 6
picks an hour. An improvement in the bulk ordering that never reaches the top
of the ranking is worth nothing to what ships.

And the likely reason it cannot reach the top: `peakPick`'s 45s refractory
already collapses neighbouring seconds of one burst into a single pick, which
is most of what smoothing does. That became experiment 4.

**Spent?** Linear memory is spent. Two cheaper follow-ups survive it —
experiment 3b and experiment 4 — and anything recurrent comes after those.

---

## Refractory ablation — 45s is matched, not beaten (2026-12-15)

Branch `exp/refractory-ablation`, `tools/refractory-sweep.mjs`. Reproduce with
`node tools/refractory-sweep.mjs` (about 1 minute).

**Tried.** `peakPick`'s `refractorySec` swept over 0, 5, 10, 15, 20, 30, 45,
60, 90, 120, 180 on the shipped model, leave-one-channel-out, 22 fits.

**Result.** On the 8 deciding channels, nothing from 10s to 180s is
distinguishable from 45s. Only 0s and 5s are clearly worse; 10s is borderline
(upper CI edge -0.000). 45s is not optimal — it sits on a flat plateau that
starts around 10-15s.

| refractory | precision@6/h | recall | hits | paired delta vs 45s |
| --- | --- | --- | --- | --- |
| 0s | 0.030 [0.019, 0.045] | 0.078 | 46 | -0.075 [-0.110, -0.049] |
| 5s | 0.083 [0.052, 0.132] | 0.210 | 127 | -0.022 [-0.032, -0.013] |
| 10s | 0.100 [0.066, 0.151] | 0.247 | 152 | -0.006 [-0.011, -0.000] |
| 30s | 0.106 [0.071, 0.156] | 0.259 | 161 | +0.001 [-0.004, 0.005] |
| **45s** | 0.106 [0.071, 0.153] | 0.256 | 162 | baseline |
| 90s | 0.105 [0.072, 0.150] | 0.253 | 161 | -0.001 [-0.006, 0.005] |
| 180s | 0.102 [0.070, 0.144] | 0.243 | 157 | -0.003 [-0.012, 0.005] |

**What it taught us — 1: most of the detector is suppression, not scoring.**
Removing the refractory entirely drops precision from 0.106 to 0.030, a factor
of 3.5, and hits from 162 to 46. Without suppression the top picks are
adjacent seconds of the same burst, which claim one event between them and
waste the rest. About **72% of the shipped detector's hits come from
suppression rather than from scoring** (1 - 46/162; a point estimate, and the
0s interval is wide).

**What it taught us — 2: the collapse needs 10-15s, not 45s.** By 10s precision
is within 0.006 of 45s. This confirms the hypothesis the sequence null
pointed at — the refractory already collapses neighbouring seconds of one
burst, which is most of what temporal smoothing does, so there was nothing
left for memory to add at the top of the ranking. The sequence null and this
result are the same fact seen twice.

**Spent?** Yes. 45s is defensible and there is no better value to be had.
The question is closed.

### The quota bug this experiment found

`labelChannels` sets `g.hours = (to - from) / 3_600_000` — the calendar span
between a channel's first and last row. `evaluate` then sets
`k = perHour * hours`. For channels recorded in separate sessions weeks apart
that inflates the quota badly. Measured directly from the dataset:

| channel | rows | span hours | recorded hours | ratio |
| --- | --- | --- | --- | --- |
| bratishkinoff | 124,479 | 291.2 | 45.5 | 6.4x |
| ohnepixel | 106,448 | 291.2 | 32.0 | 9.1x |
| sasavot | 79,979 | 320.2 | 34.9 | 9.2x |
| thetremba | 33,617 | 320.2 | 28.0 | 11.4x |
| mobilmobil | 28,432 | 337.4 | 22.5 | 15.0x |

So "6 fires per hour" has in fact been 6 fires per hour of *calendar span*,
which is 40-90 fires per recorded hour. Two consequences:

- **Every precision@6/h number in this repo is computed against a quota 5-15x
  too large**, including the 0.0431 baseline. Comparisons between arms under
  the same quota stay valid — which is why the sequence null still stands —
  but the absolute numbers do not mean what they say.
- **The quota choice can flip a verdict.** Under the span quota, refractories
  of 90-180s read as *better* than 45s (+0.019 [0.011, 0.030] at 180s). They
  are not: hits fall from 491 to 243 and recall from 0.65 to 0.35. Precision
  only rises because with so few picks available, precision@K divides by the
  picks that exist rather than by K. Under the coverage quota that apparent
  gain disappears.

`g.hours` also feeds `perBlock`, which decides which events `qualifyEvents`
counts as scored, so the 8-channel set is itself derived from the inflated
figure. Not yet measured: what fixing it does to that set.

Fixing this changes every number in FINDINGS.md, so it is a decision rather
than a patch. It is not fixed.

## Hard negatives by chat rate — negative, and only half the hypothesis (2026-12-15)

Branch `exp/hard-negatives`, `tools/hard-negatives.mjs`. Reproduce with
`node tools/hard-negatives.mjs` (about 3 minutes).

**Tried.** Six arms that keep every positive and select the negatives the fit
sees — top 50/25/10% by the channel's own `w4_msgRate` rank, top 25% by
pooled rate, and deterministic weighted samples at pct^2 and pct^6 — against
the flat fit, leave-one-channel-out, 22 refits per arm. The negative budget is
fixed at 40,000, so the arms differ in *which* negatives are seen, not how
many.

**Result.** Worse, on every metric, monotonically with how aggressive the
selection is. On the 8 deciding channels:

| arm | precision@6/h (covered) | delta vs flat | AP | delta |
| --- | --- | --- | --- | --- |
| flat | 0.106 [0.071, 0.153] | | 0.031 | |
| top 50% by channel rate | 0.071 | -0.034 [-0.055, -0.016] | 0.019 | -0.012 [-0.027, -0.003] |
| top 25% by channel rate | 0.038 | -0.068 [-0.120, -0.031] | 0.008 | -0.023 [-0.051, -0.006] |
| top 25% by global rate | 0.035 | -0.071 [-0.123, -0.034] | 0.010 | -0.022 [-0.049, -0.005] |
| sampled pct^2 | 0.063 | -0.042 [-0.081, -0.013] | 0.015 | -0.016 [-0.037, -0.004] |
| sampled pct^6 | 0.038 | -0.068 [-0.118, -0.032] | 0.008 | -0.023 [-0.051, -0.006] |

No arm is better on any metric. AP drops with an interval excluding zero in all
six.

**What it taught us — the quiet negatives are load-bearing.** At a fixed
budget, every swap of easy negatives for loud ones made the ranking worse, and
worse in proportion to how many were swapped. The quiet seconds are not dead
weight: they are what tells the fit where the floor is. This is the opposite
of the hypothesis and it is the more useful half of the result.

**Why it probably failed, and why that matters.** "Loud" was `w4_msgRate`, and
loud is exactly what the shipped model already scores on — `messages_r4` and
`chatters_r4` are two of the fifteen features in `rateAndConvergence`.
Selecting negatives by the model's own strongest input is close to selecting
on its own score, which strips the fit's ability to calibrate the low end.

**This tested only half the hypothesis.** The hypothesis in EXPERIMENTS.md
names copypasta, raids, giveaway spam and entry spam. Those are *convergence*
phenomena, not loudness phenomena, and the dataset has direct columns for them
that this round did not use: `w4_crowdRepetition`, `w4_topTokenShare`,
`w4_msgRepetition`, `w4_crowdDiversity`, `w4_commandShare`, `w4_clipRequest`.
There is no `rate` column in the dataset — the brief was wrong about that, and
`w4_msgRate` was the right stand-in for what the brief asked, which was not
what the doc asked. A convergence-selected round is running on the same
branch.

**Spent?** Not yet. Rate-selected hard negatives are spent and clearly
negative. Convergence-selected ones are untested.

### Independently found the same quota bug

This agent and the refractory agent, working in separate worktrees with no
contact, both reported that `evaluate()`'s per-hour quota is computed from
calendar span rather than recorded time, and both gave ohnepixel's 291h-vs-32h
as the example. Two independent confirmations of the same defect.

## Sequence memory on contiguous runs — underpowered, not an answer (2026-12-15)

Branch `exp/contiguous-sequence`, a `--contiguous` flag on
`tools/sequence-experiment.mjs`. Reproduce with
`node tools/sequence-experiment.mjs --contiguous 120` (2-4 minutes).

**Tried.** The same three arms restricted to rows inside a contiguous
1-second run long enough to fill the longest lag, to test whether the original
null was a coverage artefact of zero-filled history.

**Result: the test does not exist at this sample size.** The premise in
EXPERIMENTS.md — that the surviving set "should still be large" — was wrong.

| filter | rows kept | positives | events reachable | of the 8 deciding channels |
| --- | --- | --- | --- | --- |
| unfiltered | 640,431 | 3,600 | 876 | 8 (739 events) |
| contiguous 60s | 131,284 (20.5%) | 1,006 | 230 | 6 (219 events) |
| contiguous 120s | 80,348 (12.5%) | 615 | 133 | 4 (130 events) |

At 120s only 4 of the 8 deciding channels survive, and ohnepixel alone holds 90
of their 130 events — a 4-channel set that is really two channels. elajjaz,
gotaga, rumathra and kyedae vanish entirely. Every bootstrap interval is over
2-6 channels.

All precision@6/h intervals on the 8-channel sets span zero in all four
filtered runs. One interval clears zero — scoreHistory at 120s over all
channels, [+0.0004, +0.0140] — at n=6, and the 60s run has the opposite sign
for the same arm. That is noise, not a finding.

**What it taught us.** 88.6% of gaps are exactly 1000ms, but the breaks are
scattered rather than clustered — about one per nine rows — so an unbroken
120-row run is rare. And the sparse stretches the hypothesis worried about are
where most of the deep channels' events live, so filtering them out removes
the test rather than the noise.

**Verdict.** The original unfiltered null stands with its caveat intact. It is
not confirmed on a clean set, because there is no clean set large enough to
confirm it on. Do not cite this as a confirmation.

**What would actually settle it.** An event-level or block bootstrap rather
than a channel bootstrap, which would use all the rows instead of discarding
87.5% of them. Or more continuous recording on elajjaz, gotaga, rumathra and
kyedae — but first check whether those four are sparse because of recorder
gaps, a data-build issue, or `data/live-windows.json`, which nobody has looked
at.

### The second harness defect: 14.3% of events cannot be hit at all

Independently verified from the dataset, not taken on trust. The match window
is `{ maxLeadSec: 45, graceSec: 5 }`, so a row at time t can claim an event at
`atMs` only if `t` falls in `[atMs - 45s, atMs + 5s]`. For 106 of the 739
scored events on the deciding channels, no such row exists:

| channel | scored events | reachable | unreachable |
| --- | --- | --- | --- |
| ohnepixel | 214 | 181 | 33 |
| bratishkinoff | 123 | 108 | 15 |
| elajjaz | 120 | 111 | 9 |
| sasavot | 116 | 99 | 17 |
| gotaga | 56 | 50 | 6 |
| frametamer666 | 44 | 44 | 0 |
| rumathra | 39 | 22 | 17 |
| kyedae | 27 | 18 | 9 |
| **total** | **739** | **633** | **106 (14.3%)** |

Those events sit in the recall denominator and cannot be reached by any
scorer, however good. **The recall ceiling is therefore about 0.857, not
1.000**, and every recall figure in this repo is understated by roughly that
factor. rumathra is the worst case: 17 of its 39 events, 44%, are unreachable.

This is independent of the quota bug. The harness now has two known defects,
both found by experiments that were looking for something else.

## Hard negatives by convergence — a null, and the mechanism confirmed (2026-12-15)

Branch `exp/hard-negatives`, commit `483e667`. Reproduce with
`node tools/hard-negatives.mjs --family convergence` (about 6 minutes).

**Tried.** Thirteen arms selecting negatives by the convergence signals the
hypothesis actually names rather than by loudness: `w4_crowdRepetition`,
`w4_topTokenShare`, `w4_crowdDiversity`, a combined spam score over the three,
`w4_commandShare` + `w4_clipRequest` for giveaway and entry spam, and a mixed
arm of half flat and half spam-selected.

**Result: null.** Nothing beats flat on any metric on any channel set. On the 8
deciding channels the best arms are indistinguishable from flat, and the
`crowdRepetition` arms are slightly worse with intervals excluding zero.

| arm | covered precision | delta vs flat | AP delta |
| --- | --- | --- | --- |
| flat | 0.106 [0.071, 0.153] | | |
| top 50% topTokenShare | 0.105 | -0.000 [-0.019, 0.022] | -0.002 [-0.019, 0.013] |
| top 10% topTokenShare | 0.106 | +0.000 [-0.025, 0.030] | -0.006 [-0.024, 0.009] |
| top 25% command+clipRequest | 0.105 | -0.000 [-0.009, 0.009] | +0.001 [-0.000, 0.003] |
| top 25% spam score | 0.093 | -0.012 [-0.035, 0.010] | -0.010 [-0.028, 0.002] |
| top 25% crowdRepetition | 0.070 | -0.035 [-0.058, -0.019] | -0.016 [-0.038, -0.004] |
| top 25% by rate (round 1) | 0.038 | -0.068 [-0.120, -0.031] | -0.023 [-0.051, -0.006] |

**What it taught us — 1: the mechanism behind round 1 is confirmed.** Loudness
selection cost 0.068 of covered precision and 0.165 of recall; convergence
selection costs 0 to 0.035 and 0.01 to 0.08. Selecting negatives by the
model's own strongest input is what did the damage in round 1, not hard
negatives as such. That explains round 1 without rescuing the hypothesis.

**What it taught us — 2: these really were different experiments.** Overlap
measured over all 636,831 negatives at the top-25% cut, against a chance rate
of about 0.25:

| pair | P(B given A) | reading |
| --- | --- | --- |
| rate and topTokenShare | 0.239 | chance — a genuinely independent selection |
| rate and spam score | 0.331 (chance 0.173) | mostly independent |
| rate and crowdRepetition | 0.507 (chance 0.241) | twice chance, partly a loudness proxy |
| rate and crowdDiversity | 0.540 | partly a loudness proxy |
| crowdRepetition and crowdDiversity | 0.712 | nearly the same selection |

So `topTokenShare` and the spam score tested something new and still found
nothing.

**What it taught us — 3: composition matters, not count.** The
`command+clipRequest` arm scores like flat despite excluding 92% of negatives.
Verified directly: 92.1% of negatives have both columns at exactly zero, and
`w4_clipRequest` is nonzero in only 0.1% of rows, so that arm is effectively a
near-random 40k subsample of active-chat negatives rather than a spam
selection. A near-random subsample performing like the full flat fit says the
negative *count* is not the binding constraint — which is the counterpart to
round 1's finding that the *composition* is.

**The quiet-negative floor: supported, not established.** Every fixed-budget
arm across both rounds is at best equal to flat and usually worse, which points
at the fit needing a floor of easy negatives. But the clean test has not been
run: that is the hard pool stacked *on top of* the full flat set, not swapped
into a fixed budget. The mixed arm recovers most of round 1's loss and is
still not better than flat.

**Spent?** Hard-negative *selection* is spent across both rounds — rate,
repetition, token dominance, diversity, spam score and command spam all fail.
Hard negative *addition*, at a larger budget, is untested and is the one
remaining form of this idea.

### A correction to the brief, caught by the agent

The brief said low `w4_crowdDiversity` meant convergence. It is the opposite:
`crowdDiversity = 1 - vocab/tokens` (src/features.mjs:224), so high means
convergent, and `src/baselines.mjs` sums it with `crowdRepetition` as the
convergence signal. The first run on that instruction selected silent rows —
0.3% overlap with the repetition pool — and was discarded and redone. Two of
the three briefs written for these experiments contained a factual error about
the repo, and in both cases the agent caught it rather than the orchestrator.

## What the nulls have in common

Each one tested a cheap proxy for a signal rather than the signal itself: still
frames for motion, loudness for sound, a linear fit for sequence, chat rate for
a hard negative. The pattern is worth naming because it predicts which of the
queued experiments are worth most — the ones that stop using a proxy. It also
predicts the failure mode of a brief: three of the four proxies were written
into the brief by the orchestrator, not chosen by the agent running it.

The second pattern is methodological and it has already bitten twice. Both the
audio gain and, on a looser channel bar, the sequence gain appeared on thin
channels and vanished on deep ones. `node tools/channel-events.mjs` is the
first thing to run before believing any result in this file.


---

The refractory result adds a third pattern, and it is the uncomfortable one:
the harness itself can be the finding. Sweeping a constant turned up a quota
bug that has been inflating every precision number in this repo by 5-15x. Any
experiment here is only as trustworthy as the measurement it is run through,
so when a result looks structural rather than behavioural, suspect the
harness before the model.
