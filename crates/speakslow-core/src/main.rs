mod audio;
mod contract;
mod groq;
mod ipc;

use audio::{parse_wav_peak_and_duration, WarmAudioRecorder};
use contract::{SpeakSlowStore, VoiceContract};
use groq::GroqClient;
use ipc::{ControlCmd, IpcBroadcaster};
use std::env;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

fn run_self_test(contract: &VoiceContract, wav_path: Option<&str>) -> i32 {
    let store = SpeakSlowStore::new(contract.expanded_db_path());
    let settings = store.load_settings(contract);
    let dict = store.load_dictionary();
    let client = GroqClient::new(contract.clone());

    println!("=== speakslow-core (Rust) Self-Test ===");
    println!("Contract version: {}", contract.version);
    println!("DB path: {}", contract.expanded_db_path().display());
    println!("API configured: {} | base: {}", !settings.api_key.is_empty(), settings.base_url);
    println!(
        "Models: asr={} | ai={} | mode={} | trigger={}",
        settings.asr_model, settings.ai_model, settings.typeless_mode, settings.typeless_trigger
    );
    println!("Dictionary rules loaded: {}", dict.len());

    let Some(path) = wav_path else {
        println!("No WAV provided; config + DB check PASSED.");
        return 0;
    };
    let Ok(wav) = std::fs::read(path) else {
        eprintln!("FAIL: cannot read WAV {}", path);
        return 1;
    };
    let (peak, dur) = parse_wav_peak_and_duration(&wav);
    println!("WAV loaded: {} bytes | dur={:.2}s | peak={}", wav.len(), dur, peak);
    if peak < contract.audio.silence_peak_threshold {
        println!("WAV below silence threshold; skipped API call.");
        return 0;
    }

    let (raw_opt, engine, asr_ms) = client.transcribe(&wav, dur, &settings);
    let Some(raw) = raw_opt else {
        eprintln!("FAIL: Groq ASR failed ({}, {}ms)", engine, asr_ms);
        return 2;
    };
    let dict_applied = SpeakSlowStore::apply_dictionary(&raw, &dict);
    let (polished, ai_ms) = client.proofread(
        &dict_applied,
        "Terminal",
        "speakslow-core Rust Self-Test",
        "",
        &settings,
    );
    let final_text = SpeakSlowStore::apply_dictionary(&polished, &dict);

    println!("ASR [{}] ({}ms): {}", engine, asr_ms, raw);
    println!("Proofread [{}] ({}ms): {}", settings.ai_model, ai_ms, final_text);
    println!("TOTAL pipeline: {}ms | SELF-TEST PASSED", asr_ms + ai_ms);
    0
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut contract_path: Option<String> = None;
    let mut is_self_test = false;
    let mut self_test_wav: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--contract" => {
                if i + 1 < args.len() {
                    contract_path = Some(args[i + 1].clone());
                    i += 1;
                }
            }
            "--self-test" => {
                is_self_test = true;
                if i + 1 < args.len() && !args[i + 1].starts_with("--") {
                    self_test_wav = Some(args[i + 1].clone());
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    let contract = match VoiceContract::load(contract_path.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Contract load error: {}", e);
            std::process::exit(1);
        }
    };

    if is_self_test {
        std::process::exit(run_self_test(&contract, self_test_wav.as_deref()));
    }

    let store = Arc::new(SpeakSlowStore::new(contract.expanded_db_path()));
    let _settings = store.load_settings(&contract);
    let dict = store.load_dictionary();
    let recorder = WarmAudioRecorder::start_warm(
        contract.audio.sample_rate,
        contract.audio.prefer_builtin_mic,
    );
    let client = Arc::new(GroqClient::new(contract.clone()));

    println!(
        "speakslow-core (Rust) started | pid={} | stream_ok={} | socket={} | dict={}",
        std::process::id(),
        recorder.is_ready(),
        contract.ipc_socket_path,
        dict.len()
    );

    let rec_cmd = recorder.handle();
    let store_cmd = store.clone();
    let client_cmd = client.clone();
    let contract_cmd = contract.clone();
    let ipc_holder: Arc<std::sync::Mutex<Option<IpcBroadcaster>>> =
        Arc::new(std::sync::Mutex::new(None));
    let ipc_ref = ipc_holder.clone();
    let gen_counter = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let cur_state = Arc::new(std::sync::Mutex::new("idle".to_string()));
    let gen_cmd = gen_counter.clone();
    let st_cmd = cur_state.clone();

    let ipc = IpcBroadcaster::start(&contract.ipc_socket_path, move |cmd| {
        let emit = |s: &str, d: &str| {
            if let Ok(mut cs) = st_cmd.lock() {
                *cs = s.to_string();
            }
            if let Ok(g) = ipc_ref.lock() {
                if let Some(b) = g.as_ref() {
                    b.emit(s, d);
                }
            }
        };
        match cmd {
            ControlCmd::Status => {
                let s = st_cmd.lock().map(|g| g.clone()).unwrap_or_else(|_| "idle".to_string());
                emit(&s, "ready");
            }
            ControlCmd::Cancel => {
                gen_cmd.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                rec_cmd.cancel_capture();
                emit("idle", "cancelled");
            }
            ControlCmd::Start => {
                gen_cmd.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                rec_cmd.begin_capture();
                emit("recording", "");
                let c = client_cmd.clone();
                let s = store_cmd.load_settings(&contract_cmd);
                thread::spawn(move || c.prewarm(&s));
            }
            ControlCmd::Stop => {
                let my_gen = gen_cmd.load(std::sync::atomic::Ordering::SeqCst);
                let audio = rec_cmd.end_capture();
                if audio.peak < contract_cmd.audio.silence_peak_threshold || audio.duration_sec < 0.15 {
                    emit("idle", "silence_gated");
                    return;
                }
                emit("transcribing", "");
                let c = client_cmd.clone();
                let st = store_cmd.clone();
                let ct = contract_cmd.clone();
                let ipc_w = ipc_ref.clone();
                let gen_w = gen_cmd.clone();
                let cur_w = st_cmd.clone();
                thread::spawn(move || {
                    let emit_bg = |s: &str, d: &str| {
                        if let Ok(mut cs) = cur_w.lock() {
                            *cs = s.to_string();
                        }
                        if let Ok(g) = ipc_w.lock() {
                            if let Some(b) = g.as_ref() {
                                b.emit(s, d);
                            }
                        }
                    };
                    let settings = st.load_settings(&ct);
                    let dict = st.load_dictionary();
                    let (raw_opt, engine, _) = c.transcribe(&audio.wav_data, audio.duration_sec, &settings);
                    if gen_w.load(std::sync::atomic::Ordering::SeqCst) != my_gen {
                        return;
                    }
                    let Some(raw) = raw_opt.filter(|s| !s.is_empty()) else {
                        emit_bg("idle", engine);
                        return;
                    };
                    let d1 = SpeakSlowStore::apply_dictionary(&raw, &dict);
                    emit_bg("polishing", "");
                    let (polished, _) = c.proofread(&d1, "", "", "", &settings);
                    if gen_w.load(std::sync::atomic::Ordering::SeqCst) != my_gen {
                        return;
                    }
                    let final_text = SpeakSlowStore::apply_dictionary(&polished, &dict);
                    st.save_transcription(&final_text, &raw, &final_text, audio.duration_sec, audio.wav_data.len());
                    emit_bg("done", &final_text);
                    thread::sleep(Duration::from_millis(500));
                    if gen_w.load(std::sync::atomic::Ordering::SeqCst) == my_gen {
                        emit_bg("idle", "");
                    }
                });
            }
        }
    });

    if let Ok(mut g) = ipc_holder.lock() {
        *g = Some(ipc.clone());
    }
    ipc.emit("idle", "booted");

    loop {
        thread::sleep(Duration::from_secs(3600));
    }
}
