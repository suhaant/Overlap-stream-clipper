#!/usr/bin/env bash
# Fetch the whisper weights the caption stage needs. ~465 MB, gitignored.
#
#   bash tools/fetch-model.sh            # small, multilingual (the default)
#   bash tools/fetch-model.sh small.en   # English-only, a little better on English
#
# Multilingual is the default on purpose: a third of the recorded channels are
# Russian, French, Japanese, Korean or Chinese, and an English-only model does
# not report that -- it invents English. Detecting the language is what lets
# the pipeline refuse to caption a stream it cannot read.
set -euo pipefail
MODEL="${1:-small}"
DEST="models/ggml-${MODEL}.bin"
mkdir -p models
if [ -s "$DEST" ]; then echo "already have $DEST"; exit 0; fi
echo "fetching ggml-${MODEL}.bin into models/ ..."
curl -L --fail --progress-bar \
  -o "$DEST" \
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${MODEL}.bin"
ls -lh "$DEST"
