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
| 1 | Hard negatives | — | not started | — |
| 2 | Per-channel adaptation | — | not started | — |
| 3b | Sequence memory, contiguous runs | — | not started | — |
| 4 | Refractory ablation | — | not started | — |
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

## What the three nulls have in common

Each one tested a cheap proxy for a signal rather than the signal itself: still
frames for motion, loudness for sound, a linear fit for sequence. The pattern
is worth naming because it predicts which of the queued experiments are worth
most — the ones that stop using a proxy.

The second pattern is methodological and it has already bitten twice. Both the
audio gain and, on a looser channel bar, the sequence gain appeared on thin
channels and vanished on deep ones. `node tools/channel-events.mjs` is the
first thing to run before believing any result in this file.
