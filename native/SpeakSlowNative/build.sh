#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/native/SpeakSlowNative/Sources"
OUT="$ROOT/native/bin"
mkdir -p "$OUT"

CORE_FILES=(
  "$SRC/ContractAndStore.swift"
  "$SRC/AudioAndNetwork.swift"
  "$SRC/SystemBridgeAndIPC.swift"
  "$SRC/EngineRunner.swift"
)

echo "Building SpeakSlowCore (headless, zero AppKit)..."
swiftc -O "${CORE_FILES[@]}" "$SRC/HeadlessMain.swift" \
  -o "$OUT/SpeakSlowCore" \
  -lsqlite3 \
  -framework Foundation \
  -framework AudioToolbox \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework ApplicationServices \
  -framework Speech

echo "Building SpeakSlowNative (Menu Bar + Floating Pill)..."
swiftc -O "${CORE_FILES[@]}" "$SRC/AppKitMain.swift" \
  -o "$OUT/SpeakSlowNative" \
  -lsqlite3 \
  -framework AppKit \
  -framework Foundation \
  -framework AudioToolbox \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework ApplicationServices \
  -framework Speech

ls -lh "$OUT/SpeakSlowCore" "$OUT/SpeakSlowNative"
