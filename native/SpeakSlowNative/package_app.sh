#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$ROOT/dist/SpeakSlowNative.app"
CONTENTS="$APP_DIR/Contents"
MACOS="$CONTENTS/MacOS"
RESOURCES="$CONTENTS/Resources"

"$ROOT/native/SpeakSlowNative/build.sh"

rm -rf "$APP_DIR"
mkdir -p "$MACOS" "$RESOURCES"

cp "$ROOT/native/bin/SpeakSlowNative" "$MACOS/SpeakSlowNative"
cp "$ROOT/config/voice-engine-contract.json" "$RESOURCES/voice-engine-contract.json"

cat << 'EOF' > "$CONTENTS/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_TW</string>
  <key>CFBundleExecutable</key>
  <string>SpeakSlowNative</string>
  <key>CFBundleIdentifier</key>
  <string>com.ryan.speakslow.native</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>SpeakSlowNative</string>
  <key>CFBundleDisplayName</key>
  <string>聲聲慢 Native</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>聲聲慢 Native 需要使用內建麥克風進行語音聽寫。</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>聲聲慢 Native 在離線或網路超時時使用系統端側語音辨識作為降級備援。</string>
</dict>
</plist>
EOF

SIGN_ID="${SPEAKSLOW_CODESIGN_ID:-GG-Local-CodeSign}"
if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"$SIGN_ID\""; then
  echo "Signing with identity: $SIGN_ID"
  codesign --force --deep --sign "$SIGN_ID" "$APP_DIR" 2>&1
else
  echo "Identity $SIGN_ID not found; falling back to ad-hoc signing"
  codesign --force --deep --sign - "$APP_DIR" 2>&1 || true
fi
ls -lh "$APP_DIR/Contents/MacOS/SpeakSlowNative"
echo "Packaged: $APP_DIR"
