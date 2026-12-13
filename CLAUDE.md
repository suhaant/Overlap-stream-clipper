# hypecut

Watches live Twitch chat, predicts clip-worthy moments, cuts and posts them.
Node >= 22, ESM only (`"type": "module"`). No build step, no lint, no TypeScript.

## Commands

- `npm test` — the whole suite (`node --test tests/*.test.mjs`). Must be green before any commit.
- `npm run evaluate` — score the current model against the labelled dataset.
- `npm run build-dataset` — rebuild `data/dataset.jsonl` from recorded chat.
- Every other entry point is a one-liner in `package.json` scripts. Read it before writing a new tool.

## Traps that have each cost a day

**The dataset is larger than a JavaScript string can hold.** `data/dataset.jsonl` is
~665k rows. `readFileSync(path, 'utf8')` on it throws `ERR_STRING_TOO_LONG`. Stream it
with `readline.createInterface` — see `tools/tolerance-sweep.mjs` or
`tools/modality-experiment.mjs` for the shape.

**Never spread an array into a call.** `Math.min(...times)` with hundreds of thousands
of elements throws `RangeError: Maximum call stack size exceeded`. This bug has been
fixed three separate times in this repo (`src/features.mjs`, `src/labelled.mjs`). Write
the loop.

**`MODEL_FEATURES` is 45 columns and every file in `models/` was fitted on exactly
those 45, in order.** Adding or removing one silently invalidates every stored model:
the weights still load and still produce scores, just against the wrong vector. If a
change to the base feature set is genuinely wanted, it needs a retrain and a new model
file in the same commit. New modality features (audio, video) are emitted only for rows
that carry them, which is why they do not disturb the count.

**Dataset rows are restricted to broadcast time** via `data/live-windows.json`. A stale
file silently discards every recent window — a rebuild that returns far fewer rows than
expected means that file needs `npm run live-windows` first, not that the recorder
failed.

## Measurement honesty

Most of the backlog is measurement, and most measurements here come back null. The rules:

- Lead with the measured number and its sample size. Never present one sampled output of
  a probabilistic system as a demo.
- Precision@K on a channel with fewer than ~25 clip events is not a measurement.
  Averaging several such channels manufactures effects that vanish when the channels get
  deeper. This has happened; see `docs/FINDINGS.md`.
- A null result is a finding. Write it up narrowly — say what was measured, not what was
  concluded about the modality in general.
- `docs/FINDINGS.md` is the record of what has been measured. `BACKLOG.md` is what is
  queued. Both get updated by the change that affects them, in the same commit.

## Commits

- One commit per coherent piece. Several small commits beat one large one.
- Scope `git add` to the files the message names. **Never `git add -A`.**
- Messages are a declarative sentence saying what changed or what was learned, no
  prefixes and no bullet list: "Stop labelChannels blowing the stack on the full
  dataset", "Audio is a coin too, and the gain was a small-sample artefact".
- Pushing is the user's call. Do not push unless asked in the current conversation.

## Secrets

`.env` is gitignored and stays that way. `data/chat/.salt` salts the hashed chatter ids
in recorded chat — it must never be committed or published alongside that data, and must
stay stable across restarts. Recorded chat stores salted hashes only: no login, no raw
user id.
