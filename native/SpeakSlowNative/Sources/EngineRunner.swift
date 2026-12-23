import Foundation

final class SpeakSlowEngine {
    let contract: VoiceContract
    let store: SpeakSlowStore
    let recorder: CoreAudioRecorder
    let pipeline: GroqPipeline
    let ipc: StatusEventBroadcaster
    private(set) var settings: RuntimeSettings
    private(set) var dictRules: [DictRule]
    private var lastContext = ActiveAppContext(pid: 0, bundleId: "", appName: "", windowTitle: "", selectedText: "")
    private let stateLock = NSLock()
    private var generation: UInt64 = 0
    private let workQueue = DispatchQueue(label: "com.speakslow.native.work", qos: .userInitiated)
    private var hotkeyTap: HotkeyTap?

    var onStateChange: ((String, String) -> Void)?
    let soundFeedback: Bool
    private(set) var lastAqStatus: OSStatus = 0
    private(set) var lastTapOk: Bool = false
    private let stateFilePath = "/tmp/speakslow-native-state.json"

    init(contractPath: String? = nil, soundFeedback: Bool = true) {
        self.contract = VoiceContract.load(explicitPath: contractPath)
        self.store = SpeakSlowStore(dbPath: contract.expandedDbPath)
        self.settings = store.loadSettings(contract: contract)
        self.dictRules = store.loadDictionary()
        self.recorder = CoreAudioRecorder(sampleRate: contract.audio.sample_rate)
        self.pipeline = GroqPipeline(contract: contract)
        self.ipc = StatusEventBroadcaster(socketPath: contract.ipc_socket_path)
        self.soundFeedback = soundFeedback
    }

    private func writeStateFile(_ state: String, detail: String = "") {
        let payload: [String: Any] = [
            "pid": Int(getpid()),
            "state": state,
            "tap_ok": lastTapOk,
            "aq_status": Int(lastAqStatus),
            "detail": detail,
            "ts": Int(Date().timeIntervalSince1970 * 1000)
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        let url = URL(fileURLWithPath: stateFilePath)
        try? data.write(to: url, options: .atomic)
    }

    private func updateState(_ state: String, detail: String = "") {
        writeStateFile(state, detail: detail)
        ipc.emit(state: state, detail: detail)
        onStateChange?(state, detail)
    }

    func handleSystemWake() {
        let prev = lastAqStatus
        let st = recorder.ensureWarm(preferBuiltIn: contract.audio.prefer_builtin_mic)
        lastAqStatus = st
        if prev != st || st != noErr {
            print("WAKE check | aq_status=\(st)")
            fflush(stdout)
        }
        writeStateFile(lastTapOk ? "idle" : "permission_required", detail: "wake")
    }

    func startDaemon() -> Bool {
        ipc.start()
        let aqStatus = recorder.startWarm(preferBuiltIn: contract.audio.prefer_builtin_mic)
        self.lastAqStatus = aqStatus
        print("SpeakSlowEngine started | pid=\(getpid()) | aq_status=\(aqStatus) | trigger=\(settings.typelessTrigger) | mode=\(settings.typelessMode) | dict=\(dictRules.count)")
        fflush(stdout)

        let tap = HotkeyTap(trigger: settings.typelessTrigger, mode: settings.typelessMode)
        tap.onStart = { [weak self] in self?.handleRecordStart() }
        tap.onStop = { [weak self] in self?.handleRecordStop() }
        tap.onCancel = { [weak self] in self?.handleRecordCancel() }
        self.hotkeyTap = tap

        let ok = tap.start()
        self.lastTapOk = ok
        if !ok {
            fputs("WARN: CGEventTap requires Accessibility permission for this binary.\n", stderr)
            updateState("permission_required", detail: "CGEventTap failed")
            return false
        }
        updateState("idle")
        return ok
    }

    func reloadConfig() {
        self.settings = store.loadSettings(contract: contract)
        self.dictRules = store.loadDictionary()
    }

    private func handleRecordStart() {
        stateLock.lock()
        generation &+= 1
        let myGen = generation
        lastContext = ActiveAppContext(pid: 0, bundleId: "", appName: "", windowTitle: "", selectedText: "")
        stateLock.unlock()

        recorder.beginCapture()
        if soundFeedback { MacSystemBridge.playFeedbackSound(start: true) }
        updateState("recording")
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let newSettings = self.store.loadSettings(contract: self.contract)
            let newDict = self.store.loadDictionary()
            let ctx = MacSystemBridge.captureActiveContext()
            self.stateLock.lock()
            let stillCurrent = (self.generation == myGen)
            if stillCurrent {
                self.settings = newSettings
                self.dictRules = newDict
                self.lastContext = ctx
            }
            self.stateLock.unlock()
            if stillCurrent {
                self.pipeline.prewarm(settings: newSettings)
            }
        }
    }

    private func handleRecordCancel() {
        stateLock.lock()
        generation &+= 1
        stateLock.unlock()
        recorder.cancelCapture()
        updateState("idle", detail: "cancelled")
    }

    private func handleRecordStop() {
        let audio = recorder.endCapture()
        stateLock.lock()
        let myGen = generation
        stateLock.unlock()

        if audio.peak < contract.audio.silence_peak_threshold || audio.durationSec < 0.15 {
            updateState("idle", detail: "silence_gated peak=\(audio.peak)")
            return
        }
        updateState("transcribing")

        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            guard self.generation == myGen else {
                self.stateLock.unlock()
                return
            }
            let ctx = self.lastContext
            let curSettings = self.settings
            let curDict = self.dictRules
            self.stateLock.unlock()

            var (rawText, engine, asrMs) = self.pipeline.transcribeGroq(wavData: audio.wavData, durationSec: audio.durationSec, settings: curSettings)
            if rawText == nil {
                let fb = self.pipeline.transcribeAppleOnDeviceFallback(wavData: audio.wavData)
                rawText = fb.text
                engine = fb.engine
                asrMs += fb.elapsedMs
            }

            self.stateLock.lock()
            let stillValid1 = (self.generation == myGen)
            self.stateLock.unlock()
            guard stillValid1 else { return }

            guard let raw = rawText, !raw.isEmpty else {
                self.updateState("idle", detail: "empty (\(engine))")
                return
            }

            let dictApplied = self.store.applyDictionary(raw, rules: curDict)
            self.updateState("polishing")
            let (polished, aiMs) = self.pipeline.proofread(
                rawText: dictApplied,
                appName: ctx.appName,
                windowTitle: ctx.windowTitle,
                selectedText: ctx.selectedText,
                settings: curSettings
            )
            let finalText = self.store.applyDictionary(polished, rules: curDict)

            self.stateLock.lock()
            let stillValid2 = (self.generation == myGen)
            self.stateLock.unlock()
            guard stillValid2 else { return }

            guard !finalText.isEmpty else {
                self.updateState("idle", detail: "empty_after_polish")
                return
            }

            let allowEnter = curSettings.autoEnterAfterPaste && curSettings.autoEnterAllowlist.contains(ctx.bundleId)
            MacSystemBridge.pasteText(finalText, autoEnter: allowEnter)
            if self.soundFeedback { MacSystemBridge.playFeedbackSound(start: false) }
            self.store.saveTranscription(
                text: finalText,
                rawText: raw,
                processedText: finalText,
                duration: audio.durationSec,
                fileSize: audio.wavData.count
            )
            print("DONE [\(engine)] asr=\(asrMs)ms ai=\(aiMs)ms chars=\(finalText.count)")
            fflush(stdout)
            self.updateState("done", detail: finalText)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                guard let self = self else { return }
                self.stateLock.lock()
                let isSame = (self.generation == myGen)
                self.stateLock.unlock()
                if isSame { self.updateState("idle") }
            }
        }
    }

    func runSelfTest(wavPath: String?) -> Int32 {
        print("=== SpeakSlowNative Self-Test ===")
        print("Contract version: \(contract.version)")
        print("DB path: \(contract.expandedDbPath)")
        print("API configured: \(!settings.apiKey.isEmpty) | base: \(settings.baseUrl)")
        print("Models: asr=\(settings.asrModel) | ai=\(settings.aiModel) | mode=\(settings.typelessMode) | trigger=\(settings.typelessTrigger)")
        print("Dictionary rules loaded: \(dictRules.count)")

        // Deterministic P1 rule assertions (hallucination exact-vs-prefix & selection rewrite intent guard)
        let p1Ok = pipeline.isHallucination("，訂閱。", durationSec: 2.0)
            && pipeline.isHallucination("點讚！", durationSec: 2.0)
            && pipeline.isHallucination("MBC", durationSec: 2.0)
            && pipeline.isHallucination("是否有意義？", durationSec: 1.5)
            && pipeline.isHallucination("字幕由某某提供", durationSec: 2.0)
            && !pipeline.isHallucination("訂閱這個方案很划算", durationSec: 2.0)
            && !pipeline.isHallucination("這樣做是否有意義", durationSec: 2.0)
            && !pipeline.isHallucination("點讚數突破一萬", durationSec: 2.0)
            && !pipeline.isHallucination("MBC新聞報導", durationSec: 2.0)
            && !pipeline.shouldSelectionRewrite(rawText: "我等等去買晚餐", selectedText: "Hello world")
            && pipeline.shouldSelectionRewrite(rawText: "幫我翻譯成繁體中文", selectedText: "Hello world")
            && pipeline.shouldSelectionRewrite(rawText: "please polish this", selectedText: "Hello world")
        if !p1Ok {
            print("FAIL: P1 hallucination / selection-rewrite guard assertions failed")
            return 3
        }
        print("P1 rules check: PASSED (hallucination exact-vs-prefix + selection-rewrite intent guard)")

        guard let path = wavPath, let wav = try? Data(contentsOf: URL(fileURLWithPath: path)) else {
            print("No WAV provided; config + DB check PASSED.")
            return 0
        }
        let (peak, dur) = CoreAudioRecorder.parseWavPeakAndDuration(wav)
        print(String(format: "WAV loaded: %d bytes | dur=%.2fs | peak=%d", wav.count, dur, peak))
        if peak < contract.audio.silence_peak_threshold {
            print("WAV below silence threshold (\(contract.audio.silence_peak_threshold)); skipped API call.")
            return 0
        }

        let (rawOpt, engine, asrMs) = pipeline.transcribeGroq(wavData: wav, durationSec: dur, settings: settings)
        guard let raw = rawOpt else {
            print("FAIL: Groq ASR failed (\(engine), \(asrMs)ms)")
            return 2
        }
        let dictApplied = store.applyDictionary(raw, rules: dictRules)
        let (polished, aiMs) = pipeline.proofread(
            rawText: dictApplied,
            appName: "Terminal",
            windowTitle: "SpeakSlowNative Self-Test",
            selectedText: "",
            settings: settings
        )
        let finalText = store.applyDictionary(polished, rules: dictRules)
        print("ASR [\(engine)] (\(asrMs)ms): \(raw)")
        print("Proofread [\(settings.aiModel)] (\(aiMs)ms): \(finalText)")
        print("TOTAL pipeline: \(asrMs + aiMs)ms | SELF-TEST PASSED")
        return 0
    }

    func shutdown() {
        recorder.shutdown()
        ipc.stop()
    }
}
