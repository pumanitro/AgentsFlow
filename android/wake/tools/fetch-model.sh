#!/usr/bin/env bash
# Fetches the wake-word model (sherpa-onnx keyword spotter, gigaspeech 3.3M), checks its sha256 and
# puts the files the app needs into src/main/assets/kws/. bpe.model goes to tools/ (only build-keywords.py reads it).
#   fetch-model.sh            does nothing when every file is already in place (--force: fetch again)
# Not the "-mobile" archive of the same release: its encoder cannot run at all (a reshape inside it fails in every
# onnxruntime tried, 1.17 to 1.32). Same weights, tokens and bpe.model otherwise.
set -euo pipefail

NAME=sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01
SHA256=f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/$NAME.tar.bz2"
RUNTIME_FILES=(
  encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx
  decoder-epoch-12-avg-2-chunk-16-left-64.onnx
  joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx
  tokens.txt
)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSETS="$HERE/../src/main/assets/kws"
mkdir -p "$ASSETS"

missing=0
for f in "${RUNTIME_FILES[@]}"; do [ -s "$ASSETS/$f" ] || missing=1; done
[ -s "$HERE/bpe.model" ] || missing=1
if [ "$missing" = 0 ] && [ "${1:-}" != --force ]; then echo "model already in place"; exit 0; fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/kws-model.XXXXXX")"   # left for the system to clean up
curl -fL --retry 3 --progress-bar -o "$WORK/model.tar.bz2" "$URL"
got="$(shasum -a 256 "$WORK/model.tar.bz2" | cut -d' ' -f1)"
if [ "$got" != "$SHA256" ]; then
  echo "sha256 mismatch: expected $SHA256, got $got; nothing installed" >&2
  exit 1
fi
tar -xjf "$WORK/model.tar.bz2" -C "$WORK"
for f in "${RUNTIME_FILES[@]}"; do cp "$WORK/$NAME/$f" "$ASSETS/$f"; done
cp "$WORK/$NAME/bpe.model" "$HERE/bpe.model"
echo "ok: $NAME ($SHA256)"
ls -l "$ASSETS"
