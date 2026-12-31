#!/usr/bin/env bash
# Puts a phone-app build on offer: the running Peers Flow serves it to the paired
# phone and through the link of scripts/mobile-e2e/phone-app-link.js.
#
#   publish-apk.sh [--abi arm64-v8a] [--no-build]
#
# --abi       build for one processor type only (about half the size)
# --no-build  publish the APK that is already there
# Target folder: $PEERSFLOW_MOBILE_APK_DIR, default ~/.peersflow-mobile
set -euo pipefail

ANDROID="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$ANDROID/app/build/outputs/apk/debug"
DEST="${PEERSFLOW_MOBILE_APK_DIR:-$HOME/.peersflow-mobile}"
ABI=""
BUILD=1

while [ $# -gt 0 ]; do
  case "$1" in
    --abi) ABI="${2:-}"; [ -n "$ABI" ] || { echo "--abi needs a value, e.g. arm64-v8a" >&2; exit 2; }; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    *) echo "unknown option: $1 (use --abi <value>, --no-build)" >&2; exit 2 ;;
  esac
done

if [ "$BUILD" = 1 ]; then
  if [ -n "$ABI" ]; then "$ANDROID/gw" assembleDebug "-Pabi=$ABI"; else "$ANDROID/gw" assembleDebug; fi
fi

META="$OUT/output-metadata.json"
[ -f "$META" ] || { echo "No build found: $META" >&2; exit 1; }
field() { node -e 'const e = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).elements[0]; process.stdout.write(String(e[process.argv[2]]))' "$META" "$1"; }
VERSION_CODE="$(field versionCode)"
VERSION_NAME="$(field versionName)"
APK="$OUT/$(field outputFile)"
[ -f "$APK" ] || { echo "No APK found: $APK" >&2; exit 1; }

# What the file really holds, not what was asked for.
ABIS="$(unzip -Z1 "$APK" | sed -n 's#^lib/\([^/]*\)/.*#\1#p' | sort -u | tr '\n' ' ' | sed 's/ $//')"
if [ -n "$ABI" ] && [ "$ABIS" != "$ABI" ]; then
  echo "Note: asked for $ABI only, but the file holds: ${ABIS:-no native code}"
fi

mkdir -p "$DEST"
cp "$APK" "$DEST/.peersflow.apk.tmp"
SIZE="$(stat -f %z "$DEST/.peersflow.apk.tmp" 2>/dev/null || stat -c %s "$DEST/.peersflow.apk.tmp")"
SHA="$(shasum -a 256 "$DEST/.peersflow.apk.tmp" | cut -d' ' -f1)"
node -e '
  const [file, code, name, size, sha, apk] = process.argv.slice(1);
  const fs = require("fs");
  fs.writeFileSync(file, JSON.stringify({ versionCode: Number(code), versionName: name, sizeBytes: Number(size), sha256: sha, builtAt: fs.statSync(apk).mtime.toISOString() }) + "\n");
' "$DEST/.release.json.tmp" "$VERSION_CODE" "$VERSION_NAME" "$SIZE" "$SHA" "$APK"
# The APK first: until release.json follows, the sizes disagree and nothing is on offer.
mv -f "$DEST/.peersflow.apk.tmp" "$DEST/peersflow.apk"
mv -f "$DEST/.release.json.tmp" "$DEST/release.json"

echo "Published to $DEST"
echo "  version  $VERSION_NAME ($VERSION_CODE)"
echo "  for      ${ABIS:-any processor}"
echo "  size     $SIZE bytes"
echo "  sha256   $SHA"
