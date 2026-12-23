import Foundation
import SQLite3

struct VoiceContract: Codable {
    struct AudioCfg: Codable {
        let sample_rate: Int
        let channels: Int
        let bits_per_sample: Int
        let prefer_builtin_mic: Bool
        let silence_peak_threshold: Int
    }
    struct AsrCfg: Codable {
        let provider: String
        let default_model: String
        let language: String
        let timeout_ms: Int
        let core_terms: [String]
        let domain_glossary: [String]
        let hallucination_patterns: [String]
        let hallucination_exact_patterns: [String]?
    }
    struct ProofreadCfg: Codable {
        let default_model: String
        let reasoning_effort: String
        let timeout_ms: Int
        let temperature: Double
        let engineering_system_prompt: String
        let selection_rewrite_system_prompt: String
        let selection_rewrite_intent_keywords: [String]?
        let engineering_apps: [String]
        let chat_apps: [String]
        let browser_apps: [String]
    }

    let version: String
    let db_path_darwin: String
    let ipc_socket_path: String
    let audio: AudioCfg
    let asr: AsrCfg
    let proofread: ProofreadCfg

    static func load(explicitPath: String? = nil) -> VoiceContract {
        var candidates: [String] = []
        if let p = explicitPath { candidates.append(p) }
        if let envPath = ProcessInfo.processInfo.environment["SPEAKSLOW_CONTRACT_PATH"] {
            candidates.append(envPath)
        }
        let exeDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        candidates.append(exeDir.appendingPathComponent("../Resources/voice-engine-contract.json").path)
        candidates.append(exeDir.appendingPathComponent("../../config/voice-engine-contract.json").path)
        candidates.append(exeDir.appendingPathComponent("../config/voice-engine-contract.json").path)
        candidates.append(FileManager.default.currentDirectoryPath + "/config/voice-engine-contract.json")

        for path in candidates {
            if let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
               let decoded = try? JSONDecoder().decode(VoiceContract.self, from: data) {
                return decoded
            }
        }
        fatalError("Unable to locate config/voice-engine-contract.json in \(candidates)")
    }

    var expandedDbPath: String {
        (db_path_darwin as NSString).expandingTildeInPath
    }

    func buildWhisperPrompt() -> String {
        var seen = Set<String>()
        var merged: [String] = []
        for term in asr.core_terms + asr.domain_glossary.prefix(12) {
            if seen.insert(term).inserted { merged.append(term) }
        }
        return "這是台灣繁體中文口述，包含中英夾雜與日常用語。常見詞彙：\(merged.joined(separator: "、"))。"
    }
}

struct RuntimeSettings {
    var apiKey: String = ""
    var baseUrl: String = "https://api.groq.com/openai/v1"
    var aiModel: String = "qwen/qwen3.8-27b"
    var asrModel: String = "whisper-large-v3-turbo"
    var enableAiOptimization: Bool = true
    var typelessMode: String = "hold"
    var typelessTrigger: String = "altRight"
    var autoEnterAfterPaste: Bool = false
    var autoEnterAllowlist: [String] = ["com.brave.Browser"]
}

struct DictRule {
    let original: String
    let replacement: String
}

final class SpeakSlowStore {
    private let dbPath: String

    init(dbPath: String) {
        self.dbPath = dbPath
    }

    private func decodeJsonSetting(_ raw: String) -> Any? {
        guard let data = raw.data(using: .utf8) else { return raw }
        if let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
            return obj
        }
        return raw
    }

    func loadSettings(contract: VoiceContract) -> RuntimeSettings {
        var s = RuntimeSettings()
        s.aiModel = contract.proofread.default_model
        s.asrModel = contract.asr.default_model

        var db: OpaquePointer?
        guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
            return s
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 1000)

        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "SELECT key, value FROM settings", -1, &stmt, nil) == SQLITE_OK {
            defer { sqlite3_finalize(stmt) }
            while sqlite3_step(stmt) == SQLITE_ROW {
                guard let kPtr = sqlite3_column_text(stmt, 0),
                      let vPtr = sqlite3_column_text(stmt, 1) else { continue }
                let key = String(cString: kPtr)
                let rawVal = String(cString: vPtr)
                let parsed = decodeJsonSetting(rawVal)

                switch key {
                case "ai_api_key":
                    if let str = parsed as? String { s.apiKey = str.trimmingCharacters(in: .whitespacesAndNewlines) }
                case "ai_base_url":
                    if let str = parsed as? String, !str.isEmpty {
                        s.baseUrl = str.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
                    }
                case "ai_model":
                    if let str = parsed as? String, !str.isEmpty { s.aiModel = str }
                case "groq_asr_model":
                    if let str = parsed as? String, !str.isEmpty { s.asrModel = str }
                case "enable_ai_optimization":
                    if let b = parsed as? Bool { s.enableAiOptimization = b }
                    else if let str = parsed as? String { s.enableAiOptimization = (str == "true") }
                case "typeless_mode":
                    if let str = parsed as? String { s.typelessMode = str }
                case "typeless_trigger":
                    if let str = parsed as? String { s.typelessTrigger = str }
                case "auto_enter_after_paste":
                    if let b = parsed as? Bool { s.autoEnterAfterPaste = b }
                case "auto_enter_allowlist":
                    if let arr = parsed as? [String] { s.autoEnterAllowlist = arr }
                default:
                    break
                }
            }
        }
        return s
    }

    func loadDictionary() -> [DictRule] {
        var rules: [DictRule] = []
        var db: OpaquePointer?
        guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
            return rules
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 1000)

        var stmt: OpaquePointer?
        let sql = "SELECT original, replacement FROM dictionary WHERE enabled = 1 ORDER BY LENGTH(original) DESC"
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            defer { sqlite3_finalize(stmt) }
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let oPtr = sqlite3_column_text(stmt, 0),
                   let rPtr = sqlite3_column_text(stmt, 1) {
                    let o = String(cString: oPtr)
                    let r = String(cString: rPtr)
                    if !o.isEmpty { rules.append(DictRule(original: o, replacement: r)) }
                }
            }
        }
        return rules
    }

    func applyDictionary(_ text: String, rules: [DictRule]) -> String {
        var out = text
        for rule in rules {
            out = out.replacingOccurrences(of: rule.original, with: rule.replacement, options: .caseInsensitive)
        }
        return out
    }

    func saveTranscription(text: String, rawText: String, processedText: String?, duration: Double, fileSize: Int) {
        var db: OpaquePointer?
        guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK else { return }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 1500)

        let sql = """
        INSERT INTO transcriptions (text, raw_text, processed_text, confidence, language, duration, file_size)
        VALUES (?, ?, ?, 1.0, 'zh-TW', ?, ?);
        """
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            defer { sqlite3_finalize(stmt) }
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            sqlite3_bind_text(stmt, 1, text, -1, transient)
            sqlite3_bind_text(stmt, 2, rawText, -1, transient)
            if let pt = processedText {
                sqlite3_bind_text(stmt, 3, pt, -1, transient)
            } else {
                sqlite3_bind_null(stmt, 3)
            }
            sqlite3_bind_double(stmt, 4, duration)
            sqlite3_bind_int(stmt, 5, Int32(fileSize))
            sqlite3_step(stmt)
        }
    }
}
