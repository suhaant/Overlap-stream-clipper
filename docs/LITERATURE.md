# What everyone else uses to find a clip-worthy moment

Read 2026-12-12, after measuring audio and video as null results here. The
question was narrow: this detector reads chat and nothing else works, so what
signals does the published work actually use, and is there a reason to think
any of them would do better?

The short answer is that two of this repo's null results are already in the
literature as null results, for the same reason, and the thing that makes
audio work elsewhere is not a feature at all.

Every number below is from the cited paper, not from here. Where a paper was
read only in part, that is said.

## Chat: the published features are a subset of the shipped ones

**Lightor** ([arXiv 1910.12201](https://arxiv.org/html/1910.12201), SFU) is
the closest published analogue to this detector. It runs logistic regression
over a 25-second sliding window on three chat features:

| Lightor | this repo |
| --- | --- |
| Message Number | `messages_r4`, `messages_r10` |
| Message Length (mean words per message) | `meanLength_r4`, `meanLength_r10` |
| Message Similarity (bag-of-words, distance to a one-cluster k-means centre) | `crowdRepetition_w4/w30/d`, `topTokenShare_w4/w30/d`, `crowdDiversity_w4/w30/d` |
| — | `chatters_r4`, `chatters_r10` |

So the shipped feature set is a superset: same three ideas, more scales, plus
distinct-chatter counts that Lightor does not use. It also deliberately
avoids keyword features ("Goal"), the same choice made here.

**Their central qualitative claim reproduces on this data.** Lightor says:
"if viewers see a highlight, they tend to leave short messages. If their
messages are long, they typically chat about something else." In the shipped
model, `meanLength_r10` carries a weight of **-0.2827** and `meanLength_r4`
**-0.0585** — both negative, so shorter messages do mean more likely clip.
Different domain, different label source, same sign. The magnitude is small
though: `chatters_r10` is +1.3774, nearly five times larger.

**They report Precision@K of 0.70-0.90.** That number is not comparable to
anything measured here, and the reasons matter more than the gap:

- **Domain.** 60 Dota 2 videos and 173 LoL videos. Esports highlights are
  discrete game events that the whole audience sees at the same instant. The
  channels here are variety and react streams, where "clip-worthy" is diffuse.
- **Labels.** "Each video contains 10 labeled highlights on average", taken
  from curated YouTube highlight compilations — editorially chosen, roughly
  ten per video. This repo's labels are individual Twitch clip presses:
  thousands of them, each one person's whim.
- **Matching.** A predicted start counts as correct if it lands anywhere in
  `[s-10, e]` — ten seconds of slack *plus the entire duration of the
  highlight*, which runs 5-50s.

**The matching difference does not favour them.** `DEFAULT_MATCH` here is
already `[event - 45s, event + 5s]`, a 50-second window, wider than
Lightor's. And sweeping the label tolerance from 3s to 15s on the full
664,723-row dataset moves precision the wrong way:

```
tol(s)  channels  positives  precision  recall
    3        22       3600     0.0310   0.6057
    5        22       5945     0.0307   0.6011
   10        22      11504     0.0297   0.5882
   15        22      16730     0.0243   0.5725
   20        22      21896     0.0232   0.5232
   30        22      31575     0.0158   0.4548
```

Precision falls monotonically as the tolerance widens, from 0.0310 to 0.0158,
because a looser label admits more rows as positive without making the top of
the ranking any better. So the gap to 0.82 is domain and label source, not
the ruler — being more generous about what counts as a hit makes this
detector look *worse*, not better.

**Their stated floor:** "Highlight Initializer requires the number of chat
messages per hour larger than 500". `MIN_MESSAGES = 5` per 4-second window
here is far stricter in bursts.

**They never claim live.** The title is "Recorded Live Videos", the
evaluation is offline, and the second stage needs crowd viewers to replay the
video. Lightor's precision is a post-hoc number.

### Chat lags the moment, and both sides measured it

Lightor learns a constant `c` to shift its chat peak back to the highlight's
start and reports `c` "in the range from 23s to 27s". A 2024 multimodal
live-streaming paper ([arXiv 2407.12002](https://arxiv.org/abs/2407.12002))
adds a whole Modality Temporal Alignment Module for "the temporal shift of
cross-modal signals".

`tools/measure-lag.mjs` here measured the clip press at a **median of 16
seconds after the chat peak, p90 42 seconds**, which is why matching is
asymmetric. Two independent datasets, two label types, and the lag lands in
the same twenty-odd seconds. This is the one place where this repo and the
literature already agree and both acted on it.

## Audio: the null result here is the published null result

[arXiv 2609.17923](https://arxiv.org/html/2609.17923) ("Audio for Sports
Highlight Detection: A Comparative Empirical Study", SV-Highlights, 320
videos across 8 sports; read verbatim through §4.5.2) ran the loudness
analysis this repo ran, and got the same answer:

| descriptor | highlight | non-highlight | difference |
| --- | --: | --: | --: |
| mean RMS loudness | -26.925 dB | -28.435 dB | 1.51 dB |
| mean peak loudness | -9.016 dB | -10.138 dB | 1.12 dB |
| low-mid energy | — | — | 0.76 dB |
| high-mid energy | — | — | 2.05 dB |

Their conclusion: the distributions "overlap substantially across all four
descriptors", and "simple acoustic statistics are informative at the
population level but are insufficient for reliable highlight detection
through fixed thresholding". They add that their model's performance "is
therefore unlikely to arise from loudness alone".

**This repo's four audio features are loudness statistics**: `rmsDelta`,
`onset`, `loudShare`, `quietShare`. They scored AUC **0.5020** across 11
channels and 4,983 positives. That is not a contradiction of the literature —
it is the literature, measured again.

**What works instead is a learned representation plus a sequence model:**

| arm | mAP | Hit@1 | IoU |
| --- | --: | --: | --: |
| Vision (MLP) | 19.98 | 35.59 | 14.07 |
| Vision (GRU) | 37.99 | 79.57 | 25.48 |
| **Audio (MLP)** | 33.55 | 76.96 | 22.68 |
| **Audio (GRU)** | **41.79** | **86.90** | **27.49** |
| Fusion (GRU) | 46.92 | 91.09 | 30.67 |

Two things to take from that table. **Audio beats video** — 41.79 against
37.99 — so audio is not a weak modality, it is the strongest single one.
And **temporal context is worth more than the modality choice**: the same
audio features go from 33.55 to 41.79 just by swapping a per-clip MLP for a
GRU over the sequence. The representation is frozen AST (Audio Spectrogram
Transformer) embeddings on non-overlapping 2-second clips.

Source separation with Demucs splits the gain: the commentator's voice alone
scores 37.39 mAP, crowd/background alone 33.52, both together 41.79 —
"complementary information rather than redundant evidence".

Other audio work points the same way. A League of Legends system uses
**caster pitch and volume**, not volume alone, and reports that "high levels
of arousal in commentator speech appears to be a powerful indicator". A 2026
broadcast-audio paper pairs audio event detection with NLP over transcribed
commentary and notes that audio-only signals are "sensitive to
league-dependent crowd behavior, commentator expressiveness, microphone
placement, mixing levels, and broadcast production practices" — which is an
argument for channel-relative features, already how this repo computes them.

## Video: everyone uses motion between consecutive frames

Nobody in this literature uses a sampled still every five seconds, which is
what produced the AUC 0.5006 here. What they use:

- **Dense optical flow** (Farneback) between consecutive frames, plus a
  colour-intensity score — the LoL coaching system, and a Twitch highlight
  app that feeds flow maps to a CNN.
- **OCR on fixed HUD regions** (Tesseract or PaddleOCR) to read killfeeds,
  kill counters and scoreboards, turning pixels into semantic game events.
  A CS2 killfeed project is explicit that "OCR assists with identifying the
  attacker; it is not the sole source of kill event detection" — rows have to
  be detected by colour and tracked across frames, because per-frame OCR
  alone is too noisy.
- **Particle-effect monitoring** and in-game message text, in older LoL work.
- **Unsupervised multi-view novelty fusion**
  ([arXiv 1807.09715](https://arxiv.org/pdf/1807.09715)), on PUBG livestreams,
  needing no labels at all.

The OCR line is the one this repo cannot copy. It depends on a fixed HUD for
a known game, and these channels are variety and react streams with no HUD to
read. Optical flow does not depend on the game, and is the honest version of
the video experiment that failed here.

## Online operation: rarer than it looks, and the published numbers often cheat

**AHA** ([arXiv 2509.16421](https://arxiv.org/abs/2509.16421), NeurIPS 2025)
is the strictest statement of the problem this repo has: "observing frames
strictly one at a time and, for each current frame, predicting its highlight
score using only past and present information, without accessing any future
frames". Frozen SigLIP into a decoder-only LLM at 1 fps, with a sliding
2048-token visual cache (17% of the unbounded one). TVSum 93.0 mAP against
TR-DETR's 87.1; Mr.HiSum 64.19 mAP@50 against PGL-SUM's 55.89.

Two things in it are worth more than the numbers:

- It points out that video-LLM highlight methods "employ post-hoc smoothing
  techniques that violate strict online constraints by implicitly using
  future information". A lot of reported performance in this area is not
  achievable live.
- Its labels are **YouTube replay counts**, which it calls "an imperfect
  proxy for true importance" that may favour "clickbait". That is the same
  class of label as a Twitch clip press, and the same caveat applies here.

It does **not** measure the value of lookahead: no experiment adds a tail, a
delayed decision, or future context. So the finding here that a 30-60 second
tail after a candidate adds nothing is neither confirmed nor contradicted by
the literature. Nobody has published the experiment.

AntPivot ([arXiv 2206.04888](https://arxiv.org/pdf/2206.04888)) is also
livestream-specific and reasons over the streamer's speech rather than shot
changes.

## Nobody has published the task this repo is doing

Searching for work that uses **Twitch clip presses as labels** turns up no
peer-reviewed paper or dataset. The closest is a personal project (cliptron)
evaluated on 13 VODs. Published livestream work labels from curated highlight
compilations, YouTube replay counts, or crowd workers. One survey note in the
results put it plainly: there is no large-scale public dataset for live
streaming highlight detection.

That cuts both ways. It means there is no published baseline to beat, so the
precision numbers here cannot be dismissed by comparison — and it means they
cannot be validated by comparison either.

## What this says to do next, in order

1. **Learned audio representation plus a sequence model.** This is the single
   clearest instruction in the literature. Loudness statistics are measured
   to fail, here and there; AST-GRU audio alone beats vision. The cheap
   version is log-mel features over 2-second clips and any model with memory
   over the window sequence, rather than the per-window logistic regression
   used now. The MLP-to-GRU swap alone was worth 8.2 mAP on their data, with
   the features held fixed.
2. **Transcribe the streamer.** Separately motivated by the Demucs result
   (voice alone 37.39 mAP), the commentary-semantics papers, and AntPivot.
   `src/transcribe.mjs` already exists and the VOD audio for 4,983 positives
   is already downloaded, so this is the cheapest untested idea.
3. **Optical flow, not sampled stills.** Motion between consecutive frames is
   what the video literature actually uses. This needs the video, not the
   frame fleet, so it is the most expensive of the three.
4. **Do not build HUD OCR.** It is the highest-precision video signal in the
   literature and it does not transfer to channels without a fixed game HUD.

What the literature does not offer is a better chat feature. Lightor's three
are already here, with more scales and an extra signal, and the sign of the
message-length effect matches. On chat, this repo is at the published state
of the art and the published state of the art is weak.

## Sources

- [Towards Extracting Highlights From Recorded Live Videos: An Implicit Crowdsourcing Approach (Lightor)](https://arxiv.org/html/1910.12201)
- [Audio for Sports Highlight Detection: A Comparative Empirical Study](https://arxiv.org/html/2609.17923)
- [AHA: Predicting What Matters Next: Online Highlight Detection Without Looking Ahead](https://arxiv.org/abs/2509.16421)
- [A Multimodal Transformer for Live Streaming Highlight Prediction](https://arxiv.org/abs/2407.12002)
- [AntPivot: Livestream Highlight Detection via Hierarchical Attention Mechanism](https://arxiv.org/pdf/2206.04888)
- [Video Highlight Prediction Using Audience Chat Reactions](https://arxiv.org/pdf/1707.08559)
- [Deep Unsupervised Multi-View Detection of Video Game Stream Highlights](https://arxiv.org/pdf/1807.09715)
- [Multi-Modal Livestream Highlight Detection from Audio, Visual, and Language Data (PhD thesis, Sheffield)](https://etheses.whiterose.ac.uk/id/eprint/32406/)
- [Autohighlight: Highlight detection in League of Legends esports broadcasts via crowd-sourced data](https://www.sciencedirect.com/science/article/pii/S2666827022000469)
- [Real-Time Game Highlight Detection for Data-driven League of Legends Coaching](http://www.iri.upc.edu/files/scidoc/3040-Real-time-game-highlight-detection-for-data-driven-league-of-legends-coaching.pdf)
- [Multimodal learning model based on video-audio-chat feature fusion for detecting e-sports highlights](https://www.sciencedirect.com/science/article/abs/pii/S156849462200480X)
- [Multi-Modal Highlight Detection in Broadcast Audio: A Deep Learning Approach](https://www.scitepress.org/Papers/2026/145852/145852.pdf)
- [Unsupervised Video Highlight Detection by Learning from Audio and Visual Recurrence (WACV 2025)](https://openaccess.thecvf.com/content/WACV2025/papers/Islam_Unsupervised_Video_Highlight_Detection_by_Learning_from_Audio_and_Visual_WACV_2025_paper.pdf)
