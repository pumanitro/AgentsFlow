#!/usr/bin/env bash
# Fetches the sherpa-onnx Android library (wake word engine of :wake) into a local Maven repo, third_party/m2.
# The project publishes it only as a GitHub release file, and a plain files("x.aar") dependency breaks library builds.
# Run once per checkout; it does nothing when the verified file is already in place. third_party/m2 is git-ignored.
set -euo pipefail

VERSION=2.0.4   # keep equal to `sherpaOnnx` in gradle/libs.versions.toml
SHA256=0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087   # also in the release's checksum.txt
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/v${VERSION}/sherpa-onnx-static-link-onnxruntime-${VERSION}.aar"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="$HERE/m2/com/k2fsa/sherpa/sherpa-onnx/$VERSION"
AAR="$DEST/sherpa-onnx-$VERSION.aar"
POM="$DEST/sherpa-onnx-$VERSION.pom"
PART="$AAR.part"

sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

mkdir -p "$DEST"

if [ -f "$AAR" ] && [ "$(sha_of "$AAR")" = "$SHA256" ]; then
  echo "sherpa-onnx $VERSION already present and verified"
else
  echo "downloading $URL"
  curl -fL --retry 3 --progress-bar -o "$PART" "$URL"
  got="$(sha_of "$PART")"
  if [ "$got" != "$SHA256" ]; then
    echo "sha256 mismatch: expected $SHA256, got $got; $PART kept for inspection, nothing installed" >&2
    exit 1
  fi
  mv -f "$PART" "$AAR"
fi

cat > "$POM" <<POM_END
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.k2fsa.sherpa</groupId>
  <artifactId>sherpa-onnx</artifactId>
  <version>$VERSION</version>
  <packaging>aar</packaging>
</project>
POM_END

echo "ok: $AAR"
echo "sha256: $SHA256"
