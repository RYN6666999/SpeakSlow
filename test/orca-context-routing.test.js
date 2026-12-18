const test = require('node:test');
const assert = require('node:assert/strict');

const {
  captureActiveContext,
  classifyAppProfile,
  ensureRestateLine,
  RESTATE_ACCEPTANCE_LINE,
} = require('../src/helpers/activeContext');
const { buildPrompts } = require('../src/helpers/aiPrompts');
const AITextProcessor = require('../src/helpers/aiTextProcessor');

test('classifyAppProfile: SlimeFleetConsole 短口述路由至 orca_engineering', () => {
  const res = classifyAppProfile(
    { appName: 'SlimeFleetConsole', bundleId: 'com.ryan.slime-fleet-console', windowTitle: 'Pod-A' },
    '幫我檢查一下 GBrain 的 PGLite 鎖狀態',
    { baseMode: 'optimize', restateEnabled: true }
  );
  assert.equal(res.profile, 'engineering');
  assert.equal(res.effectiveMode, 'orca_engineering');
  assert.equal(res.restateEnabled, false);
});

test('classifyAppProfile: SlimeFleetConsole 長口述維持 orca_engineering 忠實校對且停用 Restate', () => {
  const longDump =
    '我想要把聲聲慢改造成 Orca 專屬的語音前門，先不要動 Rust，維持 Node 加極薄 Swift helper，然後前景在 SlimeFleetConsole 或 Terminal 的時候自動注入視窗標題，長口述幫我整理成目標跟限制，不對等等，還要支援連按兩下直接打七六七七派單給史萊姆跟 Discord。';
  const res = classifyAppProfile(
    { appName: 'SlimeFleetConsole', bundleId: 'com.ryan.slime-fleet-console', windowTitle: 'SPEC-0010' },
    longDump,
    { baseMode: 'optimize', restateEnabled: true }
  );
  assert.equal(res.profile, 'engineering');
  assert.equal(res.effectiveMode, 'orca_engineering');
  assert.equal(res.restateEnabled, false);
});

test('classifyAppProfile: 瀏覽器 Gemini 分頁命中工程／AI 艙', () => {
  const res = classifyAppProfile(
    { appName: 'Brave Browser', bundleId: 'com.brave.Browser', windowTitle: 'Gemini - SPEC-0010' },
    '幫我重構這段程式碼',
    { baseMode: 'optimize' }
  );
  assert.equal(res.profile, 'engineering');
  assert.equal(res.effectiveMode, 'orca_engineering');
});

test('classifyAppProfile: Discord / LINE / Slack 路由至 chat_casual', () => {
  for (const appName of ['Discord', 'LINE', 'Slack']) {
    const res = classifyAppProfile(
      { appName, bundleId: '', windowTitle: '#general' },
      '欸我等一下十分鐘後到，先幫我點一杯微糖去冰',
      { baseMode: 'optimize' }
    );
    assert.equal(res.profile, 'chat');
    assert.equal(res.effectiveMode, 'chat_casual');
    assert.equal(res.restateEnabled, false);
  }
});

test('classifyAppProfile: 一般 App 或自身視窗降級回原版 mode', () => {
  const notes = classifyAppProfile(
    { appName: 'Notes', bundleId: 'com.apple.Notes', windowTitle: '日記' },
    '今天天氣不錯',
    { baseMode: 'optimize' }
  );
  assert.equal(notes.profile, 'default');
  assert.equal(notes.effectiveMode, 'optimize');

  const selfWin = classifyAppProfile(
    { appName: 'SpeakSlow', bundleId: 'com.speakslow.app', windowTitle: '', isSelf: true },
    '測試文字',
    { baseMode: 'optimize_long' }
  );
  assert.equal(selfWin.profile, 'default');
  assert.equal(selfWin.effectiveMode, 'optimize_long');
});

test('classifyAppProfile: 操作模式（summarize / condense）不被自動路由劫持', () => {
  const res = classifyAppProfile(
    { appName: 'Discord', bundleId: 'com.hnc.discord', windowTitle: '' },
    '這是一段要摘要的文字',
    { baseMode: 'summarize' }
  );
  assert.equal(res.profile, 'passthrough');
  assert.equal(res.effectiveMode, 'summarize');
});

test('captureActiveContext: 失敗或非合法 JSON 時靜默降級為空上下文', async () => {
  const errCtx = await captureActiveContext({
    platform: 'darwin',
    execFileFn: (_bin, _args, _opts, cb) => cb(new Error('ETIMEDOUT'), ''),
  });
  assert.equal(errCtx.appName, '');
  assert.equal(errCtx.bundleId, '');

  const badJsonCtx = await captureActiveContext({
    platform: 'darwin',
    execFileFn: (_bin, _args, _opts, cb) => cb(null, 'not-json'),
  });
  assert.equal(badJsonCtx.appName, '');

  const nonMacCtx = await captureActiveContext({ platform: 'win32' });
  assert.equal(nonMacCtx.appName, '');
});

test('ensureRestateLine: 開啟時補齊 Lauren Tan 驗收尾句且冪等不重複', () => {
  const once = ensureRestateLine('目標：完成 M1', true);
  assert.ok(once.endsWith(RESTATE_ACCEPTANCE_LINE));
  const twice = ensureRestateLine(once, true);
  assert.equal(twice, once);
  assert.equal(ensureRestateLine('目標：完成 M1', false), '目標：完成 M1');
});

test('buildPrompts: 工程 prompt 正確注入視窗標題與個人詞庫', () => {
  const prompts = buildPrompts('測試口述', {
    context: { appName: 'SlimeFleetConsole', windowTitle: 'SPEC-0010' },
    restateEnabled: true,
  });
  assert.ok(prompts.orca_braindump.includes('SlimeFleetConsole'));
  assert.ok(prompts.orca_braindump.includes('SPEC-0010'));
  assert.ok(prompts.orca_braindump.includes('GBrain'));
  assert.equal(prompts.orca_braindump.includes(RESTATE_ACCEPTANCE_LINE), false);
  assert.equal(prompts.orca_braindump.includes('**目標**'), false);
  assert.ok(prompts.chat_casual.includes('自然、簡短、道地'));
});

test('AITextProcessor: SlimeFleetConsole 長口述維持 orca_engineering 忠實校對且不附 Restate', async () => {
  const capturedPayloads = [];
  const logged = [];
  const fakeDb = {
    async getSetting(key, def) {
      const map = {
        ai_api_key: 'sk-test-secret-do-not-log',
        ai_base_url: 'https://api.example.com/v1',
        ai_model: 'deepseek/deepseek-v4.1-flash-1017',
        orca_context_routing: 'true',
        orca_restate_enabled: 'true',
      };
      return key in map ? map[key] : def;
    },
  };
  const fakeLogger = {
    info: (...args) => logged.push(args),
    warn: (...args) => logged.push(args),
    error: (...args) => logged.push(args),
  };
  const fakeFetch = async (_url, opts) => {
    capturedPayloads.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content: '**目標**：完成 SPEC-0010 M1 前景感知路由' } }],
          usage: { total_tokens: 42 },
        };
      },
    };
  };

  const processor = new AITextProcessor(fakeDb, fakeLogger, {
    captureActiveContext: async () => ({
      appName: 'SlimeFleetConsole',
      bundleId: 'com.ryan.slime-fleet-console',
      windowTitle: 'Orca-M1',
      selectedText: '',
      isSelf: false,
    }),
    fetch: fakeFetch,
  });

  await processor.captureRecordingContext();
  const longText =
    '這是一段超過八十字的工程長口述需求，我們要把聲聲慢的 M1 路由接起來，前景是 SlimeFleetConsole 的時候要自動切到 Lauren Tan 模式，並且在尾端附上重述理解的驗收句，不對等等，記得不能把明文 Token 寫進 app.log 裡面。';
  const res = await processor.processTextWithAI(longText, 'optimize');

  assert.equal(res.success, true);
  assert.equal(res.routeProfile, 'engineering');
  assert.equal(res.effectiveMode, 'orca_engineering');
  assert.equal(res.text.endsWith(RESTATE_ACCEPTANCE_LINE), false);
  assert.equal(capturedPayloads[0].messages[1].content.includes('**目標**'), false);

  const serializedLogs = JSON.stringify(logged);
  assert.equal(serializedLogs.includes('sk-test-secret-do-not-log'), false);
});

test('AITextProcessor: Discord 短口述自動走 chat_casual 且不附加 Restate', async () => {
  const capturedPayloads = [];
  const fakeDb = {
    async getSetting(key, def) {
      const map = {
        ai_api_key: 'sk-test-key',
        ai_base_url: 'https://api.example.com/v1',
        ai_model: 'deepseek/deepseek-v4.1-flash-1017',
      };
      return key in map ? map[key] : def;
    },
  };
  const fakeFetch = async (_url, opts) => {
    capturedPayloads.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: '好喔我等下十分鐘過去' } }] };
      },
    };
  };

  const processor = new AITextProcessor(fakeDb, { info() {}, warn() {}, error() {} }, {
    captureActiveContext: async () => ({
      appName: 'Discord',
      bundleId: 'com.hnc.discord',
      windowTitle: '#slime-warroom',
      selectedText: '',
      isSelf: false,
    }),
    fetch: fakeFetch,
  });

  const res = await processor.processTextWithAI('好喔我等一下十分鐘過去', 'optimize');
  assert.equal(res.success, true);
  assert.equal(res.routeProfile, 'chat');
  assert.equal(res.effectiveMode, 'chat_casual');
  assert.equal(res.text.includes(RESTATE_ACCEPTANCE_LINE), false);
  assert.ok(capturedPayloads[0].messages[1].content.includes('即時通訊'));
});
