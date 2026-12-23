# SpeakSlow Native Voice Core — Design Draft (Elephant-Goldfish Review Spec)

## 1. Objective & Hard Constraints
- **Baseline**: Current Electron + Python Sherpa-ONNX SpeakSlow occupies **860.8 MB** physical footprint (7 processes, 139 threads) on an 8 GB M2 MacBook Pro (macOS 27.2.1).
- **Target**: Reduce resident memory by **60x–170x** without sacrificing accuracy, latency (< 1s end-to-end), stability, or maintainability.
- **Dual-Track Positioning**:
  - **Track 1 (Mac-native standalone)**: `SpeakSlowNative.app` (Menu Bar + Floating Pill, **14.0 MB**) and `SpeakSlowCore` (headless zero-AppKit, **5.06 MB**).
  - **Track 2 (Cross-platform GG Plugin Core)**: Rust `speakslow-core` headless crate (**5.03 MB**, 726 KB binary) communicating over `/tmp/speakslow-core.sock` JSONL for future integration into GG Bridge (`:7677`) and unified HUD/desktop pet shells.
- **Shared Contract**: Both tracks read `config/voice-engine-contract.json` and `~/Library/Application Support/聲聲慢/transcriptions.db` (`settings`, `dictionary`, `transcriptions`) and emit identical JSONL status events (`idle`, `recording`, `transcribing`, `polishing`, `done`, `error`).

## 2. Target Files Under Review
- `config/voice-engine-contract.json`
- Track 1 (Swift):
  - `native/SpeakSlowNative/Sources/ContractAndStore.swift`
  - `native/SpeakSlowNative/Sources/AudioAndNetwork.swift`
  - `native/SpeakSlowNative/Sources/SystemBridgeAndIPC.swift`
  - `native/SpeakSlowNative/Sources/EngineRunner.swift`
  - `native/SpeakSlowNative/Sources/HeadlessMain.swift`
  - `native/SpeakSlowNative/Sources/AppKitMain.swift`
  - `native/SpeakSlowNative/build.sh`
- Track 2 (Rust):
  - `crates/speakslow-core/Cargo.toml`
  - `crates/speakslow-core/src/contract.rs`
  - `crates/speakslow-core/src/audio.rs`
  - `crates/speakslow-core/src/groq.rs`
  - `crates/speakslow-core/src/ipc.rs`
  - `crates/speakslow-core/src/main.rs`

## 3. Core Invariants
1. **Zero Bluetooth HFP Hijack**: Prefer built-in MacBook mic (`kAudioDeviceTransportTypeBuiltIn` / `cpal` built-in match) so AirPods stay on A2DP output.
2. **0ms Warm Capture**: Keep audio input stream warm while idle, without leaking RAM across repeated recordings (buffer shrunk/released immediately on `endCapture`).
3. **Resilient ASR + Proofread**: Primary Groq `whisper-large-v3-turbo` (5s timeout, `peak < 180` silence gate, YouTube hallucination filter) + Groq `qwen/qwen3.8-27b` (`reasoning_effort: "none"`) + 30-rule SQLite dictionary; Track 1 falls back to macOS on-device `SFSpeechRecognizer` (`zh-TW`) when Groq fails.
4. **In-Process Safe Paste**: Wait for Right Alt / Ctrl / Shift release before posting Cmd+V; never drop clipboard contents unexpectedly.
5. **Cold-Path Separation**: Settings UI and GG Voice Call launch on demand and exit to 0 MB when closed.
6. **GG Bridge (`:7677`) Integration (Track 2)**: Bridge connects as a client to `/tmp/speakslow-core.sock` (JSONL) to trigger `start`/`stop`/`cancel`/`status` and stream state events to GG plugins/HUD without spawning heavy runtimes.

## 4. Planned Packaging & Rollout
1. **Track 1 `.app` Bundle**: Package `SpeakSlowNative.app` (`CFBundleIdentifier: com.ryan.speakslow.native`, `LSUIElement: true`, `NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`) so macOS TCC permissions persist reliably.
2. **Track 2 GG Bridge Adapter**: Add lightweight `/voice-core/*` endpoints in GG Bridge (`:7677`) proxying `/tmp/speakslow-core.sock`.
3. **Git Backup**: Push `feat/native-voice-core` to `fork` remote.
