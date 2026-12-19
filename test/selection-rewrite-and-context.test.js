const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSelectionRewriteIntent,
  classifyAppProfile,
} = require('../src/helpers/activeContext');
const {
  buildPrompts,
  buildSelectionRewriteSystemPrompt,
  buildSelectionRewriteUserPrompt,
} = require('../src/helpers/aiPrompts');
const AITextProcessor = require('../src/helpers/aiTextProcessor');

function makeDb(overrides = {}) {
  const settings = {
    ai_api_key: 'test-key',
    ai_base_url: 'https://api.groq.com/openai/v1',
    ai_model: 'qwen/qwen3.8-27b',
    orca_context_routing: 'true',
    orca_restate_enabled: 'false',
    selection_rewrite_enabled: 'true',
    ...overrides,
  };
  return {
    async getSetting(key, fallback) {
      return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
    },
  };
}

test('isSelectionRewriteIntent: 有選取文字且口說為改寫/翻譯/精簡指令時命中', () => {
  const sel = '我們明天下午三點討論一下專案進度，順便看一下測試報告。';
  assert.equal(isSelectionRewriteIntent('翻成英文', sel), true);
  assert.equal(isSelectionRewriteIntent('改正式一點', sel), true);
  assert.equal(isSelectionRewriteIntent('幫我精簡成三點', sel), true);
  assert.equal(isSelectionRewriteIntent('translate to English', sel), true);
  assert.equal(isSelectionRewriteIntent('潤飾一下', sel), true);
});

test('isSelectionRewriteIntent: 無選取文字或一般口說不誤觸', () => {
  assert.equal(isSelectionRewriteIntent('翻成英文', ''), false);
  assert.equal(isSelectionRewriteIntent('改正式一點', 'a'), false);
  assert.equal(
    isSelectionRewriteIntent('今天天氣真好我想去買杯咖啡', '這是一段剛好反白的文字'),
    false
  );
  assert.equal(
    isSelectionRewriteIntent('好的', '這是一段剛好反白的文字'),
    false
  );
});

test('classifyAppProfile: 選區改寫優先於一般 App 路由，關閉開關則降級', () => {
  const ctx = {
    appName: 'Brave Browser',
    bundleId: 'com.brave.Browser',
    windowTitle: 'Gemini - Brave',
    selectedText: '今天這份報告需要再補一些數據。',
    isSelf: false,
  };
  const hit = classifyAppProfile(ctx, '翻成英文', { baseMode: 'optimize' });
  assert.equal(hit.profile, 'selection_rewrite');
  assert.equal(hit.effectiveMode, 'selection_rewrite');

  const disabled = classifyAppProfile(ctx, '翻成英文', {
    baseMode: 'optimize',
    selectionRewriteEnabled: false,
  });
  assert.equal(disabled.profile, 'engineering');
  assert.equal(disabled.effectiveMode, 'orca_engineering');
});

test('classifyAppProfile: Step 3 新增工程 App 與瀏覽器 AI 分頁路由正確', () => {
  const obsidian = classifyAppProfile(
    { appName: 'Obsidian', bundleId: 'md.obsidian', windowTitle: 'SPEC-0020.md', isSelf: false },
    '看一下這個 spec',
    { baseMode: 'optimize' }
  );
  assert.equal(obsidian.profile, 'engineering');
  assert.equal(obsidian.effectiveMode, 'orca_engineering');

  const perplexity = classifyAppProfile(
    { appName: 'Brave Browser', bundleId: 'com.brave.Browser', windowTitle: 'Perplexity AI - Search', isSelf: false },
    '查一下這個問題',
    { baseMode: 'optimize' }
  );
  assert.equal(perplexity.profile, 'engineering');
  assert.equal(perplexity.effectiveMode, 'orca_engineering');
});

test('buildPrompts: chat_casual 注入前景視窗標題上下文線索', () => {
  const prompts = buildPrompts('等一下見', {
    context: { appName: 'Discord', windowTitle: '#slime-fleet - Discord' },
  });
  assert.match(prompts.chat_casual, /當前前景應用：Discord/);
  assert.match(prompts.chat_casual, /當前視窗標題：#slime-fleet - Discord/);
});

test('AITextProcessor: 4 字選區指令「翻成英文」不走 0ms fast-pass 且正確帶入 <selected_text>', async () => {
  let capturedBody = null;
  const fakeFetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content: 'Let us review the project progress tomorrow at 3 PM.' } }],
          usage: { total_tokens: 42 },
        };
      },
    };
  };

  const processor = new AITextProcessor(makeDb(), { info() {}, error() {} }, {
    fetch: fakeFetch,
    captureActiveContext: async () => ({
      appName: 'Notes',
      bundleId: 'com.apple.Notes',
      windowTitle: '會議紀錄',
      selectedText: '我們明天下午三點討論專案進度。',
      isSelf: false,
    }),
  });

  const res = await processor.processTextWithAI('翻成英文', 'optimize');
  assert.equal(res.success, true);
  assert.equal(res.routeProfile, 'selection_rewrite');
  assert.equal(res.effectiveMode, 'selection_rewrite');
  assert.equal(res.fastPass, undefined);
  assert.equal(res.text, 'Let us review the project progress tomorrow at 3 PM.');
  assert.equal(capturedBody.reasoning_effort, 'none');
  assert.equal(capturedBody.messages[0].content, buildSelectionRewriteSystemPrompt());
  assert.equal(
    capturedBody.messages[1].content,
    buildSelectionRewriteUserPrompt('翻成英文', '我們明天下午三點討論專案進度。', {
      appName: 'Notes',
      windowTitle: '會議紀錄',
    })
  );
});

test('AITextProcessor: 新同音地雷「城市語言」「讀讀list」不走 fast-pass', async () => {
  let called = 0;
  const fakeFetch = async () => {
    called += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: '程式語言' } }] };
      },
    };
  };

  const processor = new AITextProcessor(makeDb(), { info() {}, error() {} }, {
    fetch: fakeFetch,
    captureActiveContext: async () => ({
      appName: 'Terminal',
      bundleId: 'com.apple.Terminal',
      windowTitle: 'zsh',
      selectedText: '',
      isSelf: false,
    }),
  });

  const res = await processor.processTextWithAI('城市語言', 'optimize');
  assert.equal(called, 1);
  assert.equal(res.text, '程式語言');
});
