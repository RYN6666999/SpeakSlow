use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::{Arc, Mutex};

pub struct CapturedAudio {
    pub wav_data: Vec<u8>,
    pub duration_sec: f64,
    pub peak: i32,
}

struct CaptureState {
    capturing: bool,
    samples: Vec<i16>,
    source_rate: u32,
    channels: usize,
}

#[derive(Clone)]
pub struct CaptureHandle {
    state: Arc<Mutex<CaptureState>>,
    target_rate: u32,
}

pub struct WarmAudioRecorder {
    handle: CaptureHandle,
    _stream: Option<cpal::Stream>,
}

impl WarmAudioRecorder {
    pub fn start_warm(target_rate: u32, prefer_builtin: bool) -> Self {
        let host = cpal::default_host();
        let device = if prefer_builtin {
            host.input_devices()
                .ok()
                .and_then(|mut devs| {
                    devs.find(|d| {
                        d.name()
                            .map(|n| {
                                let l = n.to_lowercase();
                                l.contains("macbook") || l.contains("built-in") || n.contains("內建")
                            })
                            .unwrap_or(false)
                    })
                })
                .or_else(|| host.default_input_device())
        } else {
            host.default_input_device()
        };

        let state = Arc::new(Mutex::new(CaptureState {
            capturing: false,
            samples: Vec::new(),
            source_rate: target_rate,
            channels: 1,
        }));

        let stream = device.and_then(|dev| {
            let cfg = dev.default_input_config().ok()?;
            let sr = cfg.sample_rate().0;
            let ch = cfg.channels() as usize;
            if let Ok(mut g) = state.lock() {
                g.source_rate = sr;
                g.channels = ch.max(1);
            }
            let stream_cfg: cpal::StreamConfig = cfg.clone().into();
            let st_clone = state.clone();
            let s = match cfg.sample_format() {
                cpal::SampleFormat::F32 => dev
                    .build_input_stream(
                        &stream_cfg,
                        move |data: &[f32], _| {
                            if let Ok(mut g) = st_clone.try_lock() {
                                if g.capturing {
                                    let ch = g.channels;
                                    for frame in data.chunks(ch) {
                                        let v = (frame[0].clamp(-1.0, 1.0) * 32767.0) as i16;
                                        g.samples.push(v);
                                    }
                                }
                            }
                        },
                        |_| {},
                        None,
                    )
                    .ok()?,
                cpal::SampleFormat::I16 => dev
                    .build_input_stream(
                        &stream_cfg,
                        move |data: &[i16], _| {
                            if let Ok(mut g) = st_clone.try_lock() {
                                if g.capturing {
                                    let ch = g.channels;
                                    for frame in data.chunks(ch) {
                                        g.samples.push(frame[0]);
                                    }
                                }
                            }
                        },
                        |_| {},
                        None,
                    )
                    .ok()?,
                _ => return None,
            };
            s.play().ok()?;
            Some(s)
        });

        Self {
            handle: CaptureHandle { state, target_rate },
            _stream: stream,
        }
    }

    pub fn is_ready(&self) -> bool {
        self._stream.is_some()
    }

    pub fn handle(&self) -> CaptureHandle {
        self.handle.clone()
    }
}

impl CaptureHandle {
    pub fn begin_capture(&self) {
        if let Ok(mut g) = self.state.lock() {
            let cap = (g.source_rate as usize) * 4;
            g.samples.clear();
            g.samples.reserve(cap);
            g.capturing = true;
        }
    }

    pub fn cancel_capture(&self) {
        if let Ok(mut g) = self.state.lock() {
            g.capturing = false;
            g.samples.clear();
            g.samples.shrink_to_fit();
        }
    }

    pub fn end_capture(&self) -> CapturedAudio {
        let (raw, src_rate) = {
            let mut g = self.state.lock().unwrap();
            g.capturing = false;
            let taken = std::mem::take(&mut g.samples);
            (taken, g.source_rate)
        };

        let pcm16k = if src_rate == self.target_rate || raw.is_empty() {
            raw
        } else {
            let ratio = src_rate as f64 / self.target_rate as f64;
            let out_len = (raw.len() as f64 / ratio) as usize;
            let mut out = Vec::with_capacity(out_len);
            for i in 0..out_len {
                let idx = (i as f64 * ratio) as usize;
                out.push(raw[idx.min(raw.len() - 1)]);
            }
            out
        };

        let mut peak = 0i32;
        for &s in &pcm16k {
            let a = (s as i32).abs();
            if a > peak {
                peak = a;
            }
        }
        let duration_sec = pcm16k.len() as f64 / self.target_rate as f64;
        let wav_data = encode_wav(&pcm16k, self.target_rate);
        CapturedAudio {
            wav_data,
            duration_sec,
            peak,
        }
    }
}

pub fn encode_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36u32 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        wav.extend_from_slice(&s.to_le_bytes());
    }
    wav
}

pub fn parse_wav_peak_and_duration(wav: &[u8]) -> (i32, f64) {
    if wav.len() < 44 {
        return (0, 0.0);
    }
    let sample_rate = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]);
    let data = &wav[44..];
    let total_samples = data.len() / 2;
    let step = if total_samples > 32000 { 4 } else { 1 };
    let mut peak = 0i32;
    let mut i = 0;
    while i < total_samples {
        let s = i16::from_le_bytes([data[i * 2], data[i * 2 + 1]]);
        let a = (s as i32).abs();
        if a > peak {
            peak = a;
        }
        i += step;
    }
    let dur = if sample_rate > 0 {
        total_samples as f64 / sample_rate as f64
    } else {
        0.0
    };
    (peak, dur)
}
