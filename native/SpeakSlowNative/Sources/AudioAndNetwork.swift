import Foundation
import AudioToolbox
import CoreAudio
import Speech

struct CapturedAudio {
    let wavData: Data
    let durationSec: Double
    let peak: Int
    let sampleCount: Int
}

final class CoreAudioRecorder {
    private var queue: AudioQueueRef?
    private var samples: [Int16] = []
    private let lock = NSLock()
    private var isCapturing = false
    private let sampleRate: Double

    init(sampleRate: Int = 16000) {
        self.sampleRate = Double(sampleRate)
    }

    private func findBuiltInMicUID() -> CFString? {
        var propAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var dataSize: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &propAddr, 0, nil, &dataSize) == noErr else {
            return nil
        }
        let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
        var devices = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &propAddr, 0, nil, &dataSize, &devices) == noErr else {
            return nil
        }

        for dev in devices {
            // Check input channels > 0
            var streamAddr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyStreams,
                mScope: kAudioDevicePropertyScopeInput,
                mElement: kAudioObjectPropertyElementMain
            )
            var streamSize: UInt32 = 0
            if AudioObjectGetPropertyDataSize(dev, &streamAddr, 0, nil, &streamSize) != noErr || streamSize == 0 {
                continue
            }
            var transport: UInt32 = 0
            var tSize = UInt32(MemoryLayout<UInt32>.size)
            var tAddr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyTransportType,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            if AudioObjectGetPropertyData(dev, &tAddr, 0, nil, &tSize, &transport) == noErr,
               transport == kAudioDeviceTransportTypeBuiltIn {
                var uid: Unmanaged<CFString>?
                var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
                var uidAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioDevicePropertyDeviceUID,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                if AudioObjectGetPropertyData(dev, &uidAddr, 0, nil, &uidSize, &uid) == noErr,
                   let cfUid = uid?.takeRetainedValue() {
                    return cfUid
                }
            }
        }
        return nil
    }

    @discardableResult
    func startWarm(preferBuiltIn: Bool = true) -> OSStatus {
        var fmt = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let cb: AudioQueueInputCallback = { inUserData, inAQ, inBuffer, _, inNumPackets, _ in
            guard let ptr = inUserData else { return }
            let rec = Unmanaged<CoreAudioRecorder>.fromOpaque(ptr).takeUnretainedValue()
            if inNumPackets > 0 {
                let count = Int(inNumPackets)
                let bufPtr = inBuffer.pointee.mAudioData.assumingMemoryBound(to: Int16.self)
                if rec.lock.try() {
                    if rec.isCapturing {
                        rec.samples.append(contentsOf: UnsafeBufferPointer(start: bufPtr, count: count))
                    }
                    rec.lock.unlock()
                }
            }
            AudioQueueEnqueueBuffer(inAQ, inBuffer, 0, nil)
        }
        var q: AudioQueueRef?
        let st = AudioQueueNewInput(&fmt, cb, selfPtr, nil, nil, 0, &q)
        guard st == noErr, let aq = q else { return st }
        self.queue = aq

        if preferBuiltIn, var uid = findBuiltInMicUID() {
            let size = UInt32(MemoryLayout<CFString>.size)
            AudioQueueSetProperty(aq, kAudioQueueProperty_CurrentDevice, &uid, size)
        }

        for _ in 0..<3 {
            var buf: AudioQueueBufferRef?
            AudioQueueAllocateBuffer(aq, 3200, &buf)
            if let b = buf { AudioQueueEnqueueBuffer(aq, b, 0, nil) }
        }
        return AudioQueueStart(aq, nil)
    }

    func beginCapture() {
        lock.lock()
        samples.removeAll(keepingCapacity: false)
        samples.reserveCapacity(Int(sampleRate) * 4)
        isCapturing = true
        lock.unlock()
    }

    func cancelCapture() {
        lock.lock()
        isCapturing = false
        samples.removeAll(keepingCapacity: false)
        lock.unlock()
    }

    func endCapture() -> CapturedAudio {
        lock.lock()
        isCapturing = false
        let captured = samples
        samples.removeAll(keepingCapacity: false)
        lock.unlock()

        var peak = 0
        for s in captured {
            let a = s == Int16.min ? 32767 : abs(Int(s))
            if a > peak { peak = a }
        }
        let wav = CoreAudioRecorder.encodeWav(samples: captured, sampleRate: UInt32(sampleRate))
        let dur = Double(captured.count) / sampleRate
        return CapturedAudio(wavData: wav, durationSec: dur, peak: peak, sampleCount: captured.count)
    }

    static func encodeWav(samples: [Int16], sampleRate: UInt32 = 16000) -> Data {
        let dataBytes = UInt32(samples.count * 2)
        var wav = Data(capacity: 44 + Int(dataBytes))
        func appendLE<T: FixedWidthInteger>(_ v: T) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }
        wav.append(contentsOf: "RIFF".utf8)
        appendLE(UInt32(36) + dataBytes)
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1)) // PCM
        appendLE(UInt16(1)) // mono
        appendLE(sampleRate)
        appendLE(sampleRate * 2)
        appendLE(UInt16(2))
        appendLE(UInt16(16))
        wav.append(contentsOf: "data".utf8)
        appendLE(dataBytes)
        samples.withUnsafeBytes { wav.append(contentsOf: $0) }
        return wav
    }

    static func parseWavPeakAndDuration(_ wav: Data) -> (peak: Int, durationSec: Double) {
        guard wav.count >= 44 else { return (0, 0) }
        let sampleRate = wav.subdata(in: 24..<28).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let dataBytes = wav.count - 44
        let totalSamples = dataBytes / 2
        var peak = 0
        wav.withUnsafeBytes { raw in
            let ptr = raw.baseAddress!.advanced(by: 44).assumingMemoryBound(to: Int16.self)
            let step = totalSamples > 32000 ? 4 : 1
            var i = 0
            while i < totalSamples {
                let v = ptr[i]
                let a = v == Int16.min ? 32767 : abs(Int(v))
                if a > peak { peak = a }
                i += step
            }
        }
        let dur = sampleRate > 0 ? Double(totalSamples) / Double(sampleRate) : 0
        return (peak, dur)
    }

    func isQueueRunning() -> Bool {
        guard let aq = queue else { return false }
        var running: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let st = AudioQueueGetProperty(aq, kAudioQueueProperty_IsRunning, &running, &size)
        return st == noErr && running != 0
    }

    @discardableResult
    func ensureWarm(preferBuiltIn: Bool = true) -> OSStatus {
        if isQueueRunning() { return noErr }
        shutdown()
        return startWarm(preferBuiltIn: preferBuiltIn)
    }

    func shutdown() {
        if let aq = queue {
            AudioQueueStop(aq, true)
            AudioQueueDispose(aq, true)
            queue = nil
        }
    }
}

final class GroqPipeline {
    private let contract: VoiceContract
    private let session: URLSession
    private var lastPrewarm: Date = .distantPast

    init(contract: VoiceContract) {
        self.contract = contract
        let cfg = URLSessionConfiguration.ephemeral
        cfg.waitsForConnectivity = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: cfg)
    }

    func prewarm(settings: RuntimeSettings) {
        guard Date().timeIntervalSince(lastPrewarm) > 20,
              let url = URL(string: settings.baseUrl) else { return }
        lastPrewarm = Date()
        var req = URLRequest(url: url)
        req.httpMethod = "HEAD"
        req.timeoutInterval = 2.5
        session.dataTask(with: req) { _, _, _ in }.resume()
    }

    func isHallucination(_ text: String, durationSec: Double) -> Bool {
        let punctSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "。！!？?,.，、：:；;"))
        let cleaned = text.trimmingCharacters(in: punctSet)
        if cleaned.isEmpty { return true }
        if durationSec <= 5.0 {
            let lower = cleaned.lowercased()
            for pat in contract.asr.hallucination_patterns {
                if lower.hasPrefix(pat.lowercased()) { return true }
            }
            for exact in contract.asr.hallucination_exact_patterns ?? [] {
                if lower == exact.lowercased() { return true }
            }
        }
        return false
    }

    func shouldSelectionRewrite(rawText: String, selectedText: String) -> Bool {
        guard !selectedText.isEmpty,
              selectedText.count >= 2,
              selectedText.count <= 4000,
              rawText.count <= 80 else {
            return false
        }
        let keywords = contract.proofread.selection_rewrite_intent_keywords ?? []
        guard !keywords.isEmpty else { return false }
        let lower = rawText.lowercased()
        return keywords.contains { lower.contains($0.lowercased()) }
    }

    func transcribeGroq(wavData: Data, durationSec: Double, settings: RuntimeSettings) -> (text: String?, engine: String, elapsedMs: Int) {
        let t0 = Date()
        guard !settings.apiKey.isEmpty,
              let url = URL(string: "\(settings.baseUrl)/audio/transcriptions") else {
            return (nil, "unconfigured", 0)
        }

        let boundary = "Boundary-\(UUID().uuidString)"
        var body = Data(capacity: wavData.count + 1024)
        func appendField(_ name: String, _ value: String) {
            body.append(contentsOf: "--\(boundary)\r\n".utf8)
            body.append(contentsOf: "Content-Disposition: form-data; name=\"\(name)\"\r\n\r\n".utf8)
            body.append(contentsOf: "\(value)\r\n".utf8)
        }
        body.append(contentsOf: "--\(boundary)\r\n".utf8)
        body.append(contentsOf: "Content-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n".utf8)
        body.append(contentsOf: "Content-Type: audio/wav\r\n\r\n".utf8)
        body.append(wavData)
        body.append(contentsOf: "\r\n".utf8)
        appendField("model", settings.asrModel)
        appendField("language", contract.asr.language)
        appendField("response_format", "json")
        appendField("temperature", "0")
        appendField("prompt", contract.buildWhisperPrompt())
        body.append(contentsOf: "--\(boundary)--\r\n".utf8)

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = Double(contract.asr.timeout_ms) / 1000.0
        req.setValue("Bearer \(settings.apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        req.httpBody = body

        let sem = DispatchSemaphore(value: 0)
        var resultText: String? = nil
        session.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let text = obj["text"] as? String else { return }
            resultText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        }.resume()
        _ = sem.wait(timeout: .now() + Double(contract.asr.timeout_ms) / 1000.0 + 0.5)
        let ms = Int(Date().timeIntervalSince(t0) * 1000)

        if let txt = resultText {
            if isHallucination(txt, durationSec: durationSec) {
                return ("", "groq-whisper-filtered", ms)
            }
            return (txt, "groq-whisper", ms)
        }
        return (nil, "groq-failed", ms)
    }

    func transcribeAppleOnDeviceFallback(wavData: Data) -> (text: String?, engine: String, elapsedMs: Int) {
        let t0 = Date()
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              let rec = SFSpeechRecognizer(locale: Locale(identifier: "zh-TW")),
              rec.isAvailable else {
            return (nil, "apple-speech-unavailable", 0)
        }
        let tmpUrl = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("speakslow_fb_\(UUID().uuidString).wav")
        defer { try? FileManager.default.removeItem(at: tmpUrl) }
        guard (try? wavData.write(to: tmpUrl)) != nil else { return (nil, "apple-speech-io-err", 0) }

        let req = SFSpeechURLRecognitionRequest(url: tmpUrl)
        req.requiresOnDeviceRecognition = rec.supportsOnDeviceRecognition
        req.shouldReportPartialResults = false

        let sem = DispatchSemaphore(value: 0)
        var finalTxt: String? = nil
        let task = rec.recognitionTask(with: req) { res, err in
            if let r = res, r.isFinal {
                finalTxt = r.bestTranscription.formattedString
                sem.signal()
            } else if err != nil {
                sem.signal()
            }
        }
        if sem.wait(timeout: .now() + 8.0) == .timedOut {
            task.cancel()
        }
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        return (finalTxt, "apple-ondevice", ms)
    }

    func proofread(rawText: String, appName: String, windowTitle: String, selectedText: String, settings: RuntimeSettings) -> (text: String, elapsedMs: Int) {
        let t0 = Date()
        guard settings.enableAiOptimization, !settings.apiKey.isEmpty,
              let url = URL(string: "\(settings.baseUrl)/chat/completions") else {
            return (rawText, 0)
        }

        let isSelectionRewrite = shouldSelectionRewrite(rawText: rawText, selectedText: selectedText)
        let sysPrompt: String
        let userPrompt: String
        if isSelectionRewrite {
            sysPrompt = contract.proofread.selection_rewrite_system_prompt
            userPrompt = "<selected>\n\(selectedText)\n</selected>\n<instruction>\n\(rawText)\n</instruction>"
        } else {
            sysPrompt = contract.proofread.engineering_system_prompt
            var ctxLines: [String] = []
            if !appName.isEmpty { ctxLines.append("前景應用：\(appName)") }
            if !windowTitle.isEmpty { ctxLines.append("視窗標題：\(windowTitle)") }
            let ctxPrefix = ctxLines.isEmpty ? "" : "\(ctxLines.joined(separator: " | "))\n"
            userPrompt = "\(ctxPrefix)<transcript>\n\(rawText)\n</transcript>"
        }

        let maxTokens = max(128, min(1024, (isSelectionRewrite ? selectedText.count : rawText.count) * 3 + 64))
        let payload: [String: Any] = [
            "model": settings.aiModel,
            "temperature": contract.proofread.temperature,
            "max_tokens": maxTokens,
            "reasoning_effort": contract.proofread.reasoning_effort,
            "messages": [
                ["role": "system", "content": sysPrompt],
                ["role": "user", "content": userPrompt]
            ]
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return (rawText, 0) }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = Double(contract.proofread.timeout_ms) / 1000.0
        req.setValue("Bearer \(settings.apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = body

        let sem = DispatchSemaphore(value: 0)
        var outText = rawText
        session.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let choices = obj["choices"] as? [[String: Any]],
                  let msg = choices.first?["message"] as? [String: Any],
                  let content = msg["content"] as? String else { return }
            let cleaned = content.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty { outText = cleaned }
        }.resume()
        _ = sem.wait(timeout: .now() + Double(contract.proofread.timeout_ms) / 1000.0 + 0.5)
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        return (outText, ms)
    }
}
