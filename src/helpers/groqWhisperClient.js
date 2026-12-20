/**
 * Groq Whisper (whisper-large-v3-turbo) 雲端高速 ASR 客戶端
 * 定位：主力高精度語音辨識（台灣繁中＋中英夾雜），任何逾時／斷網／限流一律靜默降級回本機 Sherpa-ONNX。
 */
const { ORCA_DOMAIN_GLOSSARY } = require('./activeContext');

const DEFAULT_GROQ_ASR_MODEL = 'whisper-large-v3-turbo';
const DEFAULT_TIMEOUT_MS = 8000;
const SILENCE_PEAK_THRESHOLD = 180; // 約 -45.2 dBFS，低於此值視為純靜音避免 Whisper 幻聽

// Whisper 靜音／低音量常見幻聽詞彙（YouTube 訓練語料殘留）
const HALLUCINATION_RE = /^(?:字幕由.*|感謝觀看.*|謝謝收看.*|謝謝大家.*|請不吝點讚.*|請訂閱.*|訂閱.*|點讚.*|Amara\.org.*|Subtitles by.*|Thank you for watching.*|Thanks for watching.*|MBC.*|시청해 주셔서.*|ご視聴ありがとう.*)$/i;

function toBuffer(audioBlob) {
  if (Buffer.isBuffer(audioBlob)) return audioBlob;
  if (audioBlob instanceof ArrayBuffer) return Buffer.from(audioBlob);
  if (ArrayBuffer.isView(audioBlob)) {
    return Buffer.from(audioBlob.buffer, audioBlob.byteOffset, audioBlob.byteLength);
  }
  return Buffer.from(audioBlob || []);
}

/**
 * 解析標準 PCM 16-bit WAV 標頭，計算時長、峰值與 RMS（供靜音防幻聽用）。
 */
function parseWavMeta(buf) {
  if (!buf || buf.length < 44) {
    return { duration: 0, peak: 0, rms: 0, sampleRate: 16000, channels: 1 };
  }
  const isRiff = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
  const channels = isRiff ? (buf.readUInt16LE(22) || 1) : 1;
  const sampleRate = isRiff ? (buf.readUInt32LE(24) || 16000) : 16000;
  const bitsPerSample = isRiff ? (buf.readUInt16LE(34) || 16) : 16;
  const bytesPerSample = Math.max(1, bitsPerSample / 8);

  // 尋找 data chunk（大多在 offset 36，部分 WAV 可能有額外 metadata chunk）
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  if (isRiff) {
    let pos = 12;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4);
      const sz = buf.readUInt32LE(pos + 4);
      if (id === 'data') {
        dataOffset = pos + 8;
        dataSize = Math.min(sz, buf.length - dataOffset);
        break;
      }
      pos += 8 + sz + (sz % 2);
    }
  }

  const totalSamples = Math.floor(dataSize / bytesPerSample);
  const duration = sampleRate > 0 && channels > 0 ? totalSamples / (sampleRate * channels) : 0;

  let peak = 0;
  let sumSq = 0;
  let count = 0;
  if (bitsPerSample === 16) {
    // 每 4 個樣本抽 1 個即可精準估出峰值與能量，減少大檔 CPU 耗時
    const step = totalSamples > 32000 ? 4 : 1;
    for (let i = 0; i + 1 < dataSize; i += 2 * step) {
      const v = buf.readInt16LE(dataOffset + i);
      const av = Math.abs(v);
      if (av > peak) peak = av;
      sumSq += v * v;
      count++;
    }
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  return { duration, peak, rms, sampleRate, channels };
}

function isWhisperHallucination(text, meta = {}) {
  const cleaned = (text || '').trim().replace(/[。！!？?,.，\s]+$/g, '');
  if (!cleaned) return true;
  if (HALLUCINATION_RE.test(cleaned)) {
    // 短錄音或低音量命中典型 YouTube 幻聽句直接丟棄
    if ((meta.duration || 0) <= 5 || (meta.rms || 0) < 600) {
      return true;
    }
  }
  return false;
}

function buildWhisperPrompt() {
  // 控制在精簡長度，避免 Whisper prompt 過長被截斷或誘發重複
  const coreTerms = [
    '聲聲慢', 'SpeakSlow', 'AGY', 'Cherry Studio', 'Obsidian', 'GitHub',
    'Chrome', 'Mac mini', 'ESP32', 'Sycove', 'GBrain', 'MCP', 'Discord', 'API',
  ];
  const merged = Array.from(new Set([...coreTerms, ...(ORCA_DOMAIN_GLOSSARY || []).slice(0, 12)]));
  return `這是台灣繁體中文口述，包含中英夾雜與日常用語。常見詞彙：${merged.join('、')}。`;
}

class GroqWhisperClient {
  constructor(databaseManager, logger = console, options = {}) {
    this.databaseManager = databaseManager;
    this.logger = logger;
    this.fetchFn = options.fetch || global.fetch;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  }

  async _resolveConfig() {
    if (!this.databaseManager) return null;
    const enabledSetting = await this.databaseManager.getSetting('groq_asr_enabled', 'true');
    if (String(enabledSetting) === 'false') return null;

    const apiKey = await this.databaseManager.getSetting('ai_api_key', '');
    const baseUrl = await this.databaseManager.getSetting('ai_base_url', '');
    const model = (await this.databaseManager.getSetting('groq_asr_model', '')) || DEFAULT_GROQ_ASR_MODEL;

    if (!apiKey || !baseUrl || !String(baseUrl).includes('api.groq.com')) {
      return null;
    }
    return {
      apiKey: String(apiKey).trim(),
      baseUrl: String(baseUrl).trim().replace(/\/+$/, ''),
      model: String(model).trim() || DEFAULT_GROQ_ASR_MODEL,
    };
  }

  async isEnabled(options = {}) {
    if (options && (options.segments || options.forceLocal)) return false;
    const cfg = await this._resolveConfig();
    return Boolean(cfg);
  }

  async transcribeAudio(audioBlob, options = {}) {
    if (options && (options.segments || options.forceLocal)) {
      return { success: false, fallback: true, reason: 'local-only-option' };
    }

    const cfg = await this._resolveConfig();
    if (!cfg) {
      return { success: false, fallback: true, reason: 'not-configured' };
    }

    const buf = toBuffer(audioBlob);
    if (!buf.length) {
      return { success: false, fallback: true, reason: 'empty-buffer' };
    }

    const meta = parseWavMeta(buf);
    if (meta.peak < SILENCE_PEAK_THRESHOLD) {
      this.logger.info?.(`🔇 Groq Whisper 靜音閘門攔截 (peak=${meta.peak}, dur=${meta.duration.toFixed(2)}s)`);
      return {
        success: true,
        text: '',
        raw_text: '',
        confidence: 0,
        language: 'zh-TW',
        duration: meta.duration,
        engine: 'groq-whisper-silence-gate',
      };
    }

    const endpoint = `${cfg.baseUrl}/audio/transcriptions`;
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', cfg.model);
    form.append('language', options?.language && String(options.language).startsWith('en') ? 'en' : 'zh');
    form.append('temperature', '0');
    form.append('prompt', buildWhisperPrompt());

    const t0 = Date.now();
    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => response.statusText);
        this.logger.warn?.(`⚠️ Groq Whisper HTTP ${response.status}，降級本機 Sherpa: ${errText.slice(0, 160)}`);
        return { success: false, fallback: true, error: `HTTP ${response.status}` };
      }

      const data = await response.json();
      const elapsedMs = Date.now() - t0;
      const rawText = (data?.text || '').trim();

      if (isWhisperHallucination(rawText, meta)) {
        this.logger.info?.(`🛡️ Groq Whisper 過濾靜音幻聽 (${elapsedMs}ms)`);
        return {
          success: true,
          text: '',
          raw_text: '',
          confidence: 0,
          language: 'zh-TW',
          duration: meta.duration,
          engine: 'groq-whisper',
          elapsedMs,
        };
      }

      this.logger.info?.(`⚡ Groq Whisper (${cfg.model}) 轉錄完成: ${elapsedMs}ms, 音訊=${meta.duration.toFixed(1)}s, 字數=${rawText.length}`);
      return {
        success: true,
        text: rawText,
        raw_text: rawText,
        confidence: 0.96,
        language: 'zh-TW',
        duration: meta.duration,
        engine: 'groq-whisper',
        elapsedMs,
      };
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      this.logger.warn?.(`⚠️ Groq Whisper 呼叫失敗 (${elapsedMs}ms)，自動退回本機 Sherpa: ${err?.message || err}`);
      return { success: false, fallback: true, error: err?.message || String(err) };
    }
  }
}

module.exports = {
  GroqWhisperClient,
  DEFAULT_GROQ_ASR_MODEL,
  parseWavMeta,
  isWhisperHallucination,
  buildWhisperPrompt,
};
