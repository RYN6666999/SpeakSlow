const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GroqWhisperClient,
  parseWavMeta,
  isWhisperHallucination,
  buildWhisperPrompt,
} = require('../src/helpers/groqWhisperClient');
const { buildEngineeringSystemPrompt } = require('../src/helpers/aiPrompts');

function makeTestWav(samples = 16000, amplitude = 8000, sampleRate = 16000) {
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf;
}

function makeMockDb(map = {}) {
  return {
    async getSetting(k, def = null) {
      return k in map ? map[k] : def;
    },
  };
}

test('parseWavMeta 正確解析 WAV 時長與音量峰值', () => {
  const wav = makeTestWav(32000, 12000, 16000);
  const meta = parseWavMeta(wav);
  assert.equal(meta.duration, 2);
  assert.ok(meta.peak >= 11900 && meta.peak <= 12000);
  assert.ok(meta.rms > 7000);
});

test('GroqWhisperClient: 純靜音直接被靜音閘門攔截不發網路請求', async () => {
  let called = 0;
  const client = new GroqWhisperClient(
    makeMockDb({ ai_api_key: 'gsk_test', ai_base_url: 'https://api.groq.com/openai/v1' }),
    { info() {}, warn() {} },
    { fetch: async () => { called++; return { ok: true, json: async () => ({ text: '幻聽' }) }; } }
  );
  const res = await client.transcribeAudio(makeTestWav(16000, 10));
  assert.equal(res.success, true);
  assert.equal(res.text, '');
  assert.equal(res.engine, 'groq-whisper-silence-gate');
  assert.equal(called, 0);
});

test('GroqWhisperClient: 成功呼叫 whisper-large-v3-turbo 並回傳台灣繁中結果', async () => {
  let capturedUrl = '';
  const client = new GroqWhisperClient(
    makeMockDb({ ai_api_key: 'gsk_test', ai_base_url: 'https://api.groq.com/openai/v1' }),
    { info() {}, warn() {} },
    {
      fetch: async (url) => {
        capturedUrl = url;
        return {
          ok: true,
          json: async () => ({ text: '我們需要自己準備瓦斯罐。' }),
        };
      },
    }
  );
  const res = await client.transcribeAudio(makeTestWav(16000, 8000));
  assert.equal(capturedUrl, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(res.success, true);
  assert.equal(res.text, '我們需要自己準備瓦斯罐。');
  assert.equal(res.engine, 'groq-whisper');
  assert.equal(res.duration, 1);
});

test('GroqWhisperClient: HTTP 錯誤或斷網時回傳 fallback=true 讓本機 Sherpa 接手', async () => {
  const client = new GroqWhisperClient(
    makeMockDb({ ai_api_key: 'gsk_test', ai_base_url: 'https://api.groq.com/openai/v1' }),
    { info() {}, warn() {} },
    {
      fetch: async () => ({ ok: false, status: 429, text: async () => 'rate limited' }),
    }
  );
  const res = await client.transcribeAudio(makeTestWav(16000, 8000));
  assert.equal(res.success, false);
  assert.equal(res.fallback, true);
});

test('GroqWhisperClient: segments=true（SRT 轉檔）或 groq_asr_enabled=false 時略過 Groq', async () => {
  const client = new GroqWhisperClient(
    makeMockDb({ ai_api_key: 'gsk_test', ai_base_url: 'https://api.groq.com/openai/v1' }),
    { info() {}, warn() {} }
  );
  const resSrt = await client.transcribeAudio(makeTestWav(16000, 8000), { segments: true });
  assert.equal(resSrt.fallback, true);

  const disabledClient = new GroqWhisperClient(
    makeMockDb({ ai_api_key: 'gsk_test', ai_base_url: 'https://api.groq.com/openai/v1', groq_asr_enabled: 'false' }),
    { info() {}, warn() {} }
  );
  const resOff = await disabledClient.transcribeAudio(makeTestWav(16000, 8000));
  assert.equal(resOff.fallback, true);
});

test('isWhisperHallucination 過濾短錄音 YouTube 字幕幻聽但保留正常語音', () => {
  assert.equal(isWhisperHallucination('感謝觀看。', { duration: 2.0, rms: 300 }), true);
  assert.equal(isWhisperHallucination('字幕由社群提供', { duration: 1.5, rms: 200 }), true);
  assert.equal(isWhisperHallucination('我們需要自己準備瓦斯罐。', { duration: 2.7, rms: 2400 }), false);
  assert.ok(buildWhisperPrompt().includes('台灣繁體中文'));
});

test('pickPreferredBuiltInMic: 系統預設為 AirPods 藍牙時自動改選 MacBook 內建麥克風', async () => {
  const { pickPreferredBuiltInMic } = await import('../src/utils/recordingSanity.mjs');
  const picked = pickPreferredBuiltInMic([
    { kind: 'audioinput', deviceId: 'default', label: 'Default - AirPods (Bluetooth)' },
    { kind: 'audioinput', deviceId: 'dev-iphone', label: 'iPhone麥克風' },
    { kind: 'audioinput', deviceId: 'dev-bh', label: 'BlackHole 2ch' },
    { kind: 'audioinput', deviceId: 'dev-mbp', label: 'MacBook Pro的麥克風 (Built-in)' },
  ]);
  assert.deepEqual(picked, {
    deviceId: 'dev-mbp',
    label: 'MacBook Pro的麥克風 (Built-in)',
    avoidedBluetooth: true,
  });

  // 預設已經是內建麥克風時不需強制覆寫
  const noOverride = pickPreferredBuiltInMic([
    { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro的麥克風 (Built-in)' },
    { kind: 'audioinput', deviceId: 'dev-mbp', label: 'MacBook Pro的麥克風 (Built-in)' },
  ]);
  assert.equal(noOverride, null);
});

test('buildEngineeringSystemPrompt 包含一般繁中同音錯字積極修正指令', () => {
  const p = buildEngineeringSystemPrompt();
  assert.ok(p.includes('積極修正所有明顯的台灣繁體中文語音辨識同音錯字'));
  assert.ok(p.includes('瓦斯罐'));
  assert.ok(p.includes('視窗'));
});
