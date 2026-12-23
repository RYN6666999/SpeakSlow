use crate::contract::{RuntimeSettings, VoiceContract};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct GroqClient {
    agent: ureq::Agent,
    contract: VoiceContract,
}

impl GroqClient {
    pub fn new(contract: VoiceContract) -> Self {
        let mut builder = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(3));
        if let Ok(tls) = native_tls::TlsConnector::new() {
            builder = builder.tls_connector(Arc::new(tls));
        }
        let agent = builder.build();
        Self { agent, contract }
    }

    pub fn prewarm(&self, settings: &RuntimeSettings) {
        let _ = self
            .agent
            .head(&settings.base_url)
            .timeout(Duration::from_millis(2500))
            .call();
    }

    pub fn is_hallucination(&self, text: &str, duration_sec: f64) -> bool {
        let cleaned = text.trim().trim_matches(|c: char| {
            matches!(
                c,
                '。' | '！' | '!' | '？' | '?' | ',' | '.' | '，' | ' ' | '、' | '：' | ':' | '；' | ';'
            )
        });
        if cleaned.is_empty() {
            return true;
        }
        if duration_sec <= 5.0 {
            let lower = cleaned.to_lowercase();
            for pat in &self.contract.asr.hallucination_patterns {
                if lower.starts_with(&pat.to_lowercase()) {
                    return true;
                }
            }
            for exact in &self.contract.asr.hallucination_exact_patterns {
                if lower == exact.to_lowercase() {
                    return true;
                }
            }
        }
        false
    }

    pub fn should_selection_rewrite(&self, raw_text: &str, selected_text: &str) -> bool {
        let sel_len = selected_text.chars().count();
        if selected_text.is_empty() || !(2..=4000).contains(&sel_len) || raw_text.chars().count() > 80 {
            return false;
        }
        if self.contract.proofread.selection_rewrite_intent_keywords.is_empty() {
            return false;
        }
        let lower = raw_text.to_lowercase();
        self.contract
            .proofread
            .selection_rewrite_intent_keywords
            .iter()
            .any(|kw| lower.contains(&kw.to_lowercase()))
    }

    pub fn transcribe(
        &self,
        wav_data: &[u8],
        duration_sec: f64,
        settings: &RuntimeSettings,
    ) -> (Option<String>, &'static str, u128) {
        let t0 = Instant::now();
        if settings.api_key.is_empty() {
            return (None, "unconfigured", 0);
        }

        let boundary = "----SpeakSlowRustBoundary7MA4YWxkTrZu0gW";
        let mut body = Vec::with_capacity(wav_data.len() + 1024);
        let push_field = |buf: &mut Vec<u8>, name: &str, val: &str| {
            buf.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
            buf.extend_from_slice(
                format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", name).as_bytes(),
            );
            buf.extend_from_slice(val.as_bytes());
            buf.extend_from_slice(b"\r\n");
        };

        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n",
        );
        body.extend_from_slice(b"Content-Type: audio/wav\r\n\r\n");
        body.extend_from_slice(wav_data);
        body.extend_from_slice(b"\r\n");

        push_field(&mut body, "model", &settings.asr_model);
        push_field(&mut body, "language", &self.contract.asr.language);
        push_field(&mut body, "response_format", "json");
        push_field(&mut body, "temperature", "0");
        push_field(&mut body, "prompt", &self.contract.build_whisper_prompt());
        body.extend_from_slice(format!("--{}--\r\n", boundary).as_bytes());

        let url = format!("{}/audio/transcriptions", settings.base_url);
        let resp = self
            .agent
            .post(&url)
            .timeout(Duration::from_millis(self.contract.asr.timeout_ms))
            .set("Authorization", &format!("Bearer {}", settings.api_key))
            .set(
                "Content-Type",
                &format!("multipart/form-data; boundary={}", boundary),
            )
            .send_bytes(&body);

        let ms = t0.elapsed().as_millis();
        match resp {
            Ok(r) => {
                if let Ok(v) = r.into_json::<Value>() {
                    if let Some(txt) = v.get("text").and_then(|x| x.as_str()) {
                        let trimmed = txt.trim();
                        if self.is_hallucination(trimmed, duration_sec) {
                            return (Some(String::new()), "groq-whisper-filtered", ms);
                        }
                        return (Some(trimmed.to_string()), "groq-whisper", ms);
                    }
                }
                (None, "groq-parse-err", ms)
            }
            Err(_) => (None, "groq-failed", ms),
        }
    }

    pub fn proofread(
        &self,
        raw_text: &str,
        app_name: &str,
        window_title: &str,
        selected_text: &str,
        settings: &RuntimeSettings,
    ) -> (String, u128) {
        let t0 = Instant::now();
        if !settings.enable_ai_optimization || settings.api_key.is_empty() {
            return (raw_text.to_string(), 0);
        }

        let is_rewrite = self.should_selection_rewrite(raw_text, selected_text);

        let (sys_prompt, user_prompt) = if is_rewrite {
            (
                self.contract.proofread.selection_rewrite_system_prompt.as_str(),
                format!(
                    "<selected>\n{}\n</selected>\n<instruction>\n{}\n</instruction>",
                    selected_text, raw_text
                ),
            )
        } else {
            let mut ctx_parts = Vec::new();
            if !app_name.is_empty() {
                ctx_parts.push(format!("前景應用：{}", app_name));
            }
            if !window_title.is_empty() {
                ctx_parts.push(format!("視窗標題：{}", window_title));
            }
            let prefix = if ctx_parts.is_empty() {
                String::new()
            } else {
                format!("{}\n", ctx_parts.join(" | "))
            };
            (
                self.contract.proofread.engineering_system_prompt.as_str(),
                format!("{}<transcript>\n{}\n</transcript>", prefix, raw_text),
            )
        };

        let base_len = if is_rewrite {
            selected_text.chars().count()
        } else {
            raw_text.chars().count()
        };
        let max_tokens = (base_len * 3 + 64).clamp(128, 1024);

        let payload = json!({
            "model": settings.ai_model,
            "temperature": self.contract.proofread.temperature,
            "max_tokens": max_tokens,
            "reasoning_effort": self.contract.proofread.reasoning_effort,
            "messages": [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": user_prompt}
            ]
        });

        let url = format!("{}/chat/completions", settings.base_url);
        let resp = self
            .agent
            .post(&url)
            .timeout(Duration::from_millis(self.contract.proofread.timeout_ms))
            .set("Authorization", &format!("Bearer {}", settings.api_key))
            .set("Content-Type", "application/json")
            .send_json(payload);

        let ms = t0.elapsed().as_millis();
        if let Ok(r) = resp {
            if let Ok(v) = r.into_json::<Value>() {
                if let Some(content) = v
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(|s| s.as_str())
                {
                    let cleaned = content.trim();
                    if !cleaned.is_empty() {
                        return (cleaned.to_string(), ms);
                    }
                }
            }
        }
        (raw_text.to_string(), ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::VoiceContract;

    fn load_client() -> GroqClient {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../config/voice-engine-contract.json");
        let contract = VoiceContract::load(Some(path)).expect("load contract");
        GroqClient::new(contract)
    }

    #[test]
    fn hallucination_exact_vs_prefix_and_leading_punct() {
        let c = load_client();
        assert!(c.is_hallucination("，訂閱。", 2.0));
        assert!(c.is_hallucination("點讚！", 2.0));
        assert!(c.is_hallucination("MBC", 2.0));
        assert!(c.is_hallucination("字幕由某某提供", 2.0));
        assert!(!c.is_hallucination("訂閱這個方案很划算", 2.0));
        assert!(!c.is_hallucination("點讚數突破一萬", 2.0));
        assert!(!c.is_hallucination("MBC新聞報導", 2.0));
        assert!(!c.is_hallucination("訂閱", 6.0));
    }

    #[test]
    fn selection_rewrite_requires_intent_keyword() {
        let c = load_client();
        assert!(!c.should_selection_rewrite("我等等去買晚餐", "Hello world"));
        assert!(c.should_selection_rewrite("幫我翻譯成繁體中文", "Hello world"));
        assert!(c.should_selection_rewrite("把這段改寫得更正式", "Hello world"));
        assert!(c.should_selection_rewrite("please polish this", "Hello world"));
        assert!(!c.should_selection_rewrite("幫我翻譯成繁體中文", ""));
    }
}
