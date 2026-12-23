use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize, Clone)]
pub struct VoiceContract {
    pub version: String,
    pub db_path_darwin: String,
    pub ipc_socket_path: String,
    pub audio: AudioCfg,
    pub asr: AsrCfg,
    pub proofread: ProofreadCfg,
}

#[derive(Debug, Deserialize, Clone)]
pub struct AudioCfg {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub prefer_builtin_mic: bool,
    pub silence_peak_threshold: i32,
}

#[derive(Debug, Deserialize, Clone)]
pub struct AsrCfg {
    pub provider: String,
    pub default_model: String,
    pub language: String,
    pub timeout_ms: u64,
    pub core_terms: Vec<String>,
    pub domain_glossary: Vec<String>,
    pub hallucination_patterns: Vec<String>,
    #[serde(default)]
    pub hallucination_exact_patterns: Vec<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ProofreadCfg {
    pub default_model: String,
    pub reasoning_effort: String,
    pub timeout_ms: u64,
    pub temperature: f64,
    pub engineering_system_prompt: String,
    pub selection_rewrite_system_prompt: String,
    #[serde(default)]
    pub selection_rewrite_intent_keywords: Vec<String>,
}

impl VoiceContract {
    pub fn load(explicit: Option<&str>) -> Result<Self, String> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(p) = explicit {
            candidates.push(PathBuf::from(p));
        }
        if let Ok(env_p) = std::env::var("SPEAKSLOW_CONTRACT_PATH") {
            candidates.push(PathBuf::from(env_p));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("../../../../config/voice-engine-contract.json"));
                candidates.push(dir.join("../../../config/voice-engine-contract.json"));
                candidates.push(dir.join("../../config/voice-engine-contract.json"));
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("config/voice-engine-contract.json"));
        }

        for p in &candidates {
            if let Ok(raw) = std::fs::read_to_string(p) {
                if let Ok(parsed) = serde_json::from_str::<VoiceContract>(&raw) {
                    return Ok(parsed);
                }
            }
        }
        Err(format!("Unable to locate voice-engine-contract.json in {:?}", candidates))
    }

    pub fn expanded_db_path(&self) -> PathBuf {
        if let Ok(override_path) = std::env::var("SPEAKSLOW_DB_PATH") {
            if !override_path.trim().is_empty() {
                return PathBuf::from(override_path);
            }
        }
        if let Some(rest) = self.db_path_darwin.strip_prefix("~/") {
            if let Ok(home) = std::env::var("HOME") {
                let p = Path::new(&home).join(rest);
                if p.exists() {
                    return p;
                }
            }
            if let Ok(user) = std::env::var("USER") {
                let p = Path::new("/Users").join(user).join(rest);
                if p.exists() {
                    return p;
                }
            }
            if let Ok(home) = std::env::var("HOME") {
                return Path::new(&home).join(rest);
            }
        }
        PathBuf::from(&self.db_path_darwin)
    }

    pub fn build_whisper_prompt(&self) -> String {
        let mut seen = HashSet::new();
        let mut merged = Vec::new();
        for term in self
            .asr
            .core_terms
            .iter()
            .chain(self.asr.domain_glossary.iter().take(12))
        {
            if seen.insert(term.as_str()) {
                merged.push(term.as_str());
            }
        }
        format!(
            "這是台灣繁體中文口述，包含中英夾雜與日常用語。常見詞彙：{}。",
            merged.join("、")
        )
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeSettings {
    pub api_key: String,
    pub base_url: String,
    pub ai_model: String,
    pub asr_model: String,
    pub enable_ai_optimization: bool,
    pub typeless_mode: String,
    pub typeless_trigger: String,
}

#[derive(Debug, Clone)]
pub struct DictRule {
    pub original: String,
    pub replacement: String,
}

pub struct SpeakSlowStore {
    db_path: PathBuf,
}

impl SpeakSlowStore {
    pub fn new(db_path: PathBuf) -> Self {
        Self { db_path }
    }

    fn parse_json_str(raw: &str) -> String {
        serde_json::from_str::<String>(raw)
            .unwrap_or_else(|_| raw.trim_matches('"').to_string())
            .trim()
            .to_string()
    }

    pub fn load_settings(&self, contract: &VoiceContract) -> RuntimeSettings {
        let mut s = RuntimeSettings {
            api_key: String::new(),
            base_url: "https://api.groq.com/openai/v1".to_string(),
            ai_model: contract.proofread.default_model.clone(),
            asr_model: contract.asr.default_model.clone(),
            enable_ai_optimization: true,
            typeless_mode: "hold".to_string(),
            typeless_trigger: "altRight".to_string(),
        };

        let Ok(conn) = Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
            return s;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(1000));
        if let Ok(mut stmt) = conn.prepare("SELECT key, value FROM settings") {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }) {
                for (key, val) in rows.flatten() {
                    match key.as_str() {
                        "ai_api_key" => s.api_key = Self::parse_json_str(&val),
                        "ai_base_url" => {
                            let u = Self::parse_json_str(&val).trim_end_matches('/').to_string();
                            if !u.is_empty() {
                                s.base_url = u;
                            }
                        }
                        "ai_model" => {
                            let m = Self::parse_json_str(&val);
                            if !m.is_empty() {
                                s.ai_model = m;
                            }
                        }
                        "groq_asr_model" => {
                            let m = Self::parse_json_str(&val);
                            if !m.is_empty() {
                                s.asr_model = m;
                            }
                        }
                        "enable_ai_optimization" => {
                            s.enable_ai_optimization =
                                serde_json::from_str::<bool>(&val).unwrap_or(val == "true");
                        }
                        "typeless_mode" => s.typeless_mode = Self::parse_json_str(&val),
                        "typeless_trigger" => s.typeless_trigger = Self::parse_json_str(&val),
                        _ => {}
                    }
                }
            }
        }
        s
    }

    pub fn load_dictionary(&self) -> Vec<DictRule> {
        let mut rules = Vec::new();
        let Ok(conn) = Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
            return rules;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(1000));
        if let Ok(mut stmt) = conn.prepare(
            "SELECT original, replacement FROM dictionary WHERE enabled = 1 ORDER BY LENGTH(original) DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok(DictRule {
                    original: row.get::<_, String>(0)?,
                    replacement: row.get::<_, String>(1)?,
                })
            }) {
                for r in rows.flatten() {
                    if !r.original.is_empty() {
                        rules.push(r);
                    }
                }
            }
        }
        rules
    }

    pub fn apply_dictionary(text: &str, rules: &[DictRule]) -> String {
        let mut out = text.to_string();
        for rule in rules {
            if rule.original.is_ascii() {
                // Safe ASCII-only byte-preserving case-insensitive scan (never panics on non-ASCII Unicode)
                let orig_bytes = rule.original.as_bytes();
                let mut res = String::with_capacity(out.len());
                let bytes = out.as_bytes();
                let mut i = 0;
                while i < bytes.len() {
                    if i + orig_bytes.len() <= bytes.len()
                        && bytes[i..i + orig_bytes.len()].eq_ignore_ascii_case(orig_bytes)
                    {
                        res.push_str(&rule.replacement);
                        i += orig_bytes.len();
                    } else if let Some(ch) = out[i..].chars().next() {
                        res.push(ch);
                        i += ch.len_utf8();
                    } else {
                        break;
                    }
                }
                out = res;
            } else if out.contains(&rule.original) {
                out = out.replace(&rule.original, &rule.replacement);
            }
        }
        out
    }

    pub fn save_transcription(
        &self,
        text: &str,
        raw_text: &str,
        processed_text: &str,
        duration: f64,
        file_size: usize,
    ) {
        let Ok(conn) = Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_WRITE) else {
            return;
        };
        let _ = conn.busy_timeout(std::time::Duration::from_millis(1500));
        let _ = conn.execute(
            "INSERT INTO transcriptions (text, raw_text, processed_text, confidence, language, duration, file_size) VALUES (?1, ?2, ?3, 1.0, 'zh-TW', ?4, ?5)",
            rusqlite::params![text, raw_text, processed_text, duration, file_size as i64],
        );
    }
}
