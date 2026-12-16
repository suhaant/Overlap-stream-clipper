# Experiments queued to make detection better

Everything here is a thing we have not tried yet, written down before it is
run so the hypothesis cannot drift to fit the result. When one finishes it
gets an entry in [EXPERIMENT-LOG.md](EXPERIMENT-LOG.md), whatever the outcome,
and the detail goes in [FINDINGS.md](FINDINGS.md).

## The baseline every experiment is measured against

From the `base` arm of `tools/sequence-experiment.mjs`, leave-one-channel-out
on the 664,723-row dataset, over the 8 channels with enough scored events to
measure (739 of 876 events):

| metric | value |
| --- | --- |
| precision@6/h | 0.0431 |
| recall | 0.643 |
| AP | 0.0312 |
| AUC | 0.658 |

Do not compare these to the older 0.141 precision in FINDINGS.md. That was 20
channels on the 118k-row November dataset with a looser channel bar. Different
denominator, not a regression.

## Before anything else: two defects in the measurement itself

Both were found by experiments that were looking for something else, and both
are verified directly against the dataset rather than taken on trust. Until
they are settled, every absolute number in this file and in FINDINGS.md is
wrong by a known factor. Comparisons between arms run through the same harness
stay valid, which is why the nulls so far still stand.

**1. The per-hour quota is computed from calendar span.** `labelChannels` sets
`g.hours = (to - from) / 3_600_000`, the span between a channel's first and
last row, and `evaluate` sets `k = perHour * hours`. For channels recorded in
sessions weeks apart that inflates the quota 5.5x to 15x — ohnepixel spans
291.2 hours and recorded 32.0. So "6 fires per hour" has been 40-90 fires per
recorded hour. It also feeds `perBlock`, which decides which events
`qualifyEvents` counts as scored, so the 8-channel set is partly derived from
the inflated figure too. Under the inflated quota a 180s refractory reads as
significantly better than 45s while recall nearly halves, so the quota can
flip a verdict.

**2. A seventh of the scored events cannot be hit by any scorer.** With the
match window at `{ maxLeadSec: 45, graceSec: 5 }`, 106 of the 739 scored
events on the deciding channels have no row in `[atMs - 45s, atMs + 5s]`.
They sit in the recall denominator anyway, so the recall ceiling is about
0.857 rather than 1.000. rumathra is the worst at 44% unreachable.

Fixing either changes every number in FINDINGS.md, which is why neither is a
patch to apply quietly. The honest options are to fix both and re-measure the
baselines once, or to leave them and report every figure as "under the shipped
harness". Not decided.

## Also queued, from what the experiments turned up

- **An event-level or block bootstrap** instead of the channel bootstrap. The
  channel bootstrap is why the contiguous rerun was untestable: it needs
  channels, and the filter leaves four. A bootstrap over events or over time
  blocks would use all the rows.
- **Find out why elajjaz, gotaga, rumathra and kyedae are sparse.** They
  vanish entirely under a 120s contiguity filter. Recorder gaps, a data-build
  issue, or a stale `data/live-windows.json` — nobody has looked, and it is
  cheap to check.
- **Convergence-selected hard negatives** — see the log entry for experiment 1.
  Rate-selected negatives are spent; the copypasta and giveaway cases the
  hypothesis actually names are untested.

## Rules that apply to every experiment here

- **Leave-one-channel-out.** Fit per fold. Never score a channel the fit saw.
- **The 8-channel set is the one to believe.** `node tools/channel-events.mjs`
  prints it. Under ~25 scored events a channel's precision@K is noise, and
  `qualifyEvents` applies the per-hour quota *before* precision@K sees
  anything, so raw event counts are a much looser bar than scored ones.
- **Report the interval, not the point.** `bootstrapCI` over per-channel
  results. An interval spanning zero is a null, and a null is a result.
- **One branch per experiment**, named below, so a null leaves no trace in
  `main` beyond its log entry.
- **Stream the dataset.** It is larger than a JS string. See CLAUDE.md.

---

## 1. Hard negatives — exp/hard-negatives

**Hypothesis.** The fit sees 653k negatives of which the overwhelming majority
are quiet seconds that no model would ever fire on. The decisions that cost
precision are the loud ones: copypasta, raids, giveaway spam, entry spam. A
fit that spends its capacity separating hype from *silence* learns a loudness
detector; one that spends it separating hype from *other loudness* might not.

**Method.** Keep every positive. Weight or subsample the negatives toward high
`rate` y=0 windows (and the raid/keyword-spam cases the backlog names), then
compare against the flat fit on held-out channels. Vary how aggressive the
reweighting is — this is a sweep, not a single arm.

**Success.** precision@6/h on the 8 channels improves with an interval clear of
zero. A recall drop at equal precision is also informative; say so either way.

**Watch for.** Reweighting changes the base rate the scores are calibrated to,
so compare ranking metrics (AP, precision@K) and not raw probabilities.

**Files.** A new `tools/hard-negatives.mjs`. May touch `src/model.mjs` to pass
sample weights into `makeLogreg` — if so, the default path must score
identically to today.

## 2. Per-channel adaptation — exp/per-channel-adaptation

**Hypothesis.** `tools/headroom.mjs` measured the oracle arm — the same 15
features fitted on the very channel they are then scored on — at **1.29x
precision at 6 fires/hour and 1.40x at 2**. That multiplier is the ceiling on
what per-channel knowledge is worth, and it is the only measured headroom
number we have. Some of it should be recoverable without cheating, from the
channel's own history at run time.

**Method.** A per-channel intercept, or partial pooling toward the fleet fit,
estimated from that channel's earlier hours only — never from the held-out
hours it is scored on. Start with the intercept alone; it is one parameter and
it is the one most likely to carry the effect.

**Success.** Any fraction of the 1.29x, with an interval clear of zero. Recovering
even a third of it beats everything else on this list.

**Watch for.** This is the experiment most likely to leak. The per-channel
parameter must come from a disjoint time range, not a random split.

**Files.** A new `tools/per-channel.mjs`; `src/model.mjs` if the intercept has
to live in the scorer.

## 3. Sequence memory on contiguous runs only — exp/contiguous-sequence

**Hypothesis.** The sequence null may be partly a coverage artefact. History is
matched by timestamp and a fifth of rows have nothing to reach back to —
t-120s is missing for 24.7% of rows, t-60s for 22.1%. Those gaps are the
sparse stretches of the file, and they were scored with zero-filled history.

**Method.** Rerun `tools/sequence-experiment.mjs` restricted to rows inside
contiguous 1-second runs long enough to fill the longest lag. 88.6% of
consecutive gaps are exactly 1000ms, so the surviving set should still be
large. Same three arms, same folds.

**Success.** scoreHistory or featureHistory moves precision@6/h on the 8
channels with an interval clear of zero. If it stays flat on a clean
contiguous set, the sequence null is confirmed rather than suspected.

**Files.** `tools/sequence-experiment.mjs` (a flag, not a rewrite).

## 4. Refractory ablation — exp/refractory-ablation

**Hypothesis.** `peakPick` applies a 45s refractory, which already collapses
neighbouring seconds of one burst into a single pick. That is most of what
temporal smoothing does, which would explain why adding memory did not move
the top of the ranking. If so, the refractory is doing real work and its
value matters.

**Method.** Sweep `refractorySec` over the shipped model on held-out channels.
Include 0 — if precision collapses without it, that is the measurement.

**Success.** Either a better value than 45s, or evidence that 45s is already
near-optimal. Both are worth knowing; the current value is a guess.

**Watch for.** The refractory interacts with the 6/h quota. Report both
together, not precision alone.

**Files.** A new `tools/refractory-sweep.mjs`. Read `src/eval.mjs`, do not
change its default.

## 5. Drop the 13 derived columns — exp/drop-derived-columns

**Not a gain — a simplification with a measured cost.** The 13 `_d` columns
are exactly `_w4 − _w30` and cost 0.0003 AP to remove. They are 13 columns of
nothing in every fit and every live score.

**Watch for.** `MODEL_FEATURES` is 45 and every file in `models/` was fitted on
exactly those 45 in that order. Changing the length or the order silently
invalidates stored models — the weights still load and score the wrong
vector. This experiment therefore has to refit and rewrite the stored models,
or it must not land.

**Files.** `src/model.mjs`, `models/`.

## 6. Learned audio representation — exp/audio-logmel

**Hypothesis.** Loudness is now measured to fail twice: AUC 0.5020 here, and
1.5 dB of mean separation with substantially overlapping distributions in the
sports-audio study. But in that same study frozen audio embeddings scored
41.79 mAP against 37.99 for its vision model. The null was about summary
statistics, not about audio.

**Method.** Log-mel over 2-second clips around labelled windows, as the cheap
first step before any pretrained embedding.

**Blocked on.** The VOD audio — 10GB, 22 files — lives in the session
scratchpad, which a reboot wipes. Some of those VODs are past Twitch's 14-day
retention and cannot be re-downloaded. **Move it somewhere durable before
starting this.**

## 7. Streamer transcription — exp/transcription

**Hypothesis.** Chat tells us the room reacted, not what it reacted to. The
words in the seconds before a spike are the only signal we have that could
say which. It also fixes captions falling back to `unclear`.

**Blocked on.** The same VOD audio, plus whisper weights, which are not
fetched.

---

## Order

1, 3 and 4 run first and in parallel: they are cheap, they touch different
files, and none needs anything the others produce. 2 is the highest-value
single item but needs care about leakage, so it runs on its own. 5 is
bookkeeping. 6 and 7 are the next genuinely new signal and both wait on the
audio being somewhere it will survive.

## Where the branches live

Each experiment runs in its own git worktree so that two of them can never
touch the same file, and so a null leaves no trace in `main`:

| branch | worktree |
| --- | --- |
| `exp/hard-negatives` | `../hypecut-wt/hard-negatives` |
| `exp/contiguous-sequence` | `../hypecut-wt/contiguous-sequence` |
| `exp/refractory-ablation` | `../hypecut-wt/refractory-ablation` |

`git worktree list` is the live answer; `git worktree remove <path>` cleans one
up once its branch has been merged or abandoned.

**A worktree starts without `data/`**, because `data/` is gitignored. Each one
therefore has a real local `data/` directory holding symlinks back to the main
checkout's inputs: `dataset-recent.jsonl`, `dataset.jsonl`, `clips`,
`videos.json`, `live-windows.json`, `model.json`, `chat`, `frames`,
`queue.jsonl`. Those are read-only — an experiment writes its results to a new
filename, which lands as a real file in its own worktree.

`videos.json` is the one that is easy to miss: without it `locateClip` returns
nothing, every clip is silently dropped, and the census reports zero events on
every channel rather than failing. If a worktree reports no events, that link
is why.

There are no npm dependencies, so a fresh worktree runs `npm test` immediately.
