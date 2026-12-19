/**
 * Orca M1｜前景 App 上下文感知與 Lauren Tan 潤飾路由
 *
 * 設計不變量（SPEC-0010）：
 * - 零新增常駐 Port、不引入 Rust，僅呼叫單檔 Swift binary（native/bin/active-context）。
 * - 硬超時上限 100ms（目標 < 50ms），失敗／無權限／非 macOS 一律靜默降級為空上下文，絕不阻斷錄音。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_BINARY_PATH = path.resolve(__dirname, '../../native/bin/active-context');
const DEFAULT_TIMEOUT_MS = 100;
const DEFAULT_BRAINDUMP_MIN_CHARS = 80;
const RESTATE_ACCEPTANCE_LINE =
  '執行前請先用你自己的話重述理解、列出假設與邊界，等我確認再動手。';

const EMPTY_CONTEXT = Object.freeze({
  bundleId: '',
  appName: '',
  windowTitle: '',
  selectedText: '',
  isSelf: false,
});

const ENGINEERING_APPS = [
  'slimefleetconsole',
  'com.ryan.slime-fleet-console',
  'terminal',
  'com.apple.terminal',
  'iterm',
  'iterm2',
  'com.googlecode.iterm2',
  'cursor',
  'com.todesktop.230313mzl4w4u92',
  'visual studio code',
  'com.microsoft.vscode',
  'code',
  'cherry studio',
  'cherrystudio',
  'warp',
  'ghostty',
  'xcode',
  'obsidian',
  'md.obsidian',
  'antigravity',
  'zed',
  'wezterm',
  'alacritty',
  'kitty',
  'windsurf',
];

const CHAT_APPS = [
  'discord',
  'com.hnc.discord',
  'line',
  'jp.naver.line.mac',
  'slack',
  'com.tinyspeck.slackmacgap',
  'telegram',
  'ru.keepcoder.telegram',
  'messages',
  'com.apple.mobilesms',
  'whatsapp',
  'wechat',
];

const BROWSER_APPS = [
  'chrome',
  'brave',
  'safari',
  'arc',
  'firefox',
  'edge',
  'dia',
  'comet',
];

const BROWSER_AI_TITLE_RE =
  /\b(gemini|chatgpt|claude|github|pull request|issues|linear|notion|perplexity|deepseek|grok|kimi|manus|genspark|stackoverflow|localhost|127\.0\.0\.1|gitlab|vercel|modal|huggingface)\b/i;
const BROWSER_CHAT_TITLE_RE = /\b(discord|slack|messenger|whatsapp|telegram)\b/i;

const SELECTION_REWRITE_MIN_SELECTED_CHARS = 2;
const SELECTION_REWRITE_MAX_SELECTED_CHARS = 4000;
const SELECTION_REWRITE_MAX_INSTRUCTION_CHARS = 80;
const SELECTION_REWRITE_INTENT_RE =
  /(?:^(?:幫我|請幫我|請|麻煩)?(?:改|翻|縮|精簡|濃縮|摘要|總結|潤飾|潤色|重寫|擴寫|修順|整理|列點|條列|換成|轉成|變成|加上|去掉|刪除)|(?:改(?:得|成|為|一下|寫|順|正式|口語|禮貌|簡短|專業)|翻(?:譯|成)|精簡(?:一下|成|為)?|濃縮|摘要|總結|潤飾|潤色|重寫|擴寫|條列(?:出來|化)?|列點|(?:正式|口語|禮貌|委婉|簡短|專業|白話)一點|\b(?:translate|rewrite|summarize|condense|polish|shorten|formal|casual|fix grammar|bullet)\b))/i;

const ORCA_DOMAIN_GLOSSARY = [
  'GBrain',
  'SlimeFleet',
  'SlimeFleetConsole',
  'SpeakSlow',
  'Speakly',
  'Typeless',
  'Orca',
  'Gemini',
  'Gemini Hands',
  'Cherry Studio',
  'Brave',
  'Karabiner',
  'REA',
  'Sherpa-ONNX',
  'Paraformer',
  'DeepSeek',
  'work-memory',
  'PGLite',
  'MCP',
  'LaunchAgent',
  'Hold 模式',
  '右 Alt',
  '右 Option',
  '右 Fn',
  'Enter',
  'bug',
  'Lag',
  '房多多',
  'Claude Code',
  'Codex',
  'Antigravity',
  'Agent',
  '@GG',
  'Obsidian',
  '獲利點',
  '利潤點',
  '開源',
  '雙重授權',
  'AGPLv3',
  'Genspark',
  'Muse',
  'synthetic-panel',
  'compute_dispatch',
  '程式語言',
  'todo list',
  'FloatingVoiceHUD',
  'Swift',
  'Electron',
  'Tauri',
  'Groq',
  'Modal',
  'Haru-4B',
  'Rattle',
  'Skypro',
  'Freefall',
  'BrowserMCP',
  'PR',
  'CLI',
  'Spec',
];

function normalizeContext(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_CONTEXT };
  }
  return {
    bundleId: typeof raw.bundleId === 'string' ? raw.bundleId.trim() : '',
    appName: typeof raw.appName === 'string' ? raw.appName.trim() : '',
    windowTitle: typeof raw.windowTitle === 'string' ? raw.windowTitle.trim() : '',
    selectedText: typeof raw.selectedText === 'string' ? raw.selectedText.trim() : '',
    isSelf: Boolean(raw.isSelf),
  };
}

/**
 * 呼叫極薄 Swift helper 讀取前景視窗資訊。
 * 任何錯誤、非 macOS、無二進位檔或超過 timeoutMs 皆靜默回傳 EMPTY_CONTEXT。
 */
function captureActiveContext(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') {
    return Promise.resolve({ ...EMPTY_CONTEXT });
  }

  const binaryPath = options.binaryPath || DEFAULT_BINARY_PATH;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const execFileFn = options.execFileFn || execFile;

  if (!options.execFileFn && !fs.existsSync(binaryPath)) {
    return Promise.resolve({ ...EMPTY_CONTEXT });
  }

  return new Promise((resolve) => {
    try {
      execFileFn(
        binaryPath,
        [],
        { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8' },
        (err, stdout) => {
          if (err || !stdout) {
            return resolve({ ...EMPTY_CONTEXT });
          }
          try {
            const parsed = JSON.parse(String(stdout).trim());
            return resolve(normalizeContext(parsed));
          } catch {
            return resolve({ ...EMPTY_CONTEXT });
          }
        }
      );
    } catch {
      resolve({ ...EMPTY_CONTEXT });
    }
  });
}

function matchesAny(haystack, patterns) {
  if (!haystack) return false;
  return patterns.some((p) => haystack === p || haystack.includes(p));
}

/**
 * 判斷是否屬於「選取文字 → 口說原地改寫」意圖：
 * - 必須前景確實有選取文字（2..4000 字）
 * - 口說指令簡短（2..80 字）且明確包含改寫／翻譯／精簡／語氣調整動詞
 * - 保守判定，避免使用者只是剛好反白文字但想正常口說輸入時誤觸
 */
function isSelectionRewriteIntent(spokenText, selectedText) {
  const sel = typeof selectedText === 'string' ? selectedText.trim() : '';
  const cmd = typeof spokenText === 'string' ? spokenText.trim() : '';
  if (sel.length < SELECTION_REWRITE_MIN_SELECTED_CHARS || sel.length > SELECTION_REWRITE_MAX_SELECTED_CHARS) {
    return false;
  }
  if (cmd.length < 2 || cmd.length > SELECTION_REWRITE_MAX_INSTRUCTION_CHARS) {
    return false;
  }
  return SELECTION_REWRITE_INTENT_RE.test(cmd);
}

/**
 * 依據前景 App、選取文字與口述內容，決定潤飾路由：
 * - selection_rewrite：前景有選取文字且口說為改寫／翻譯／精簡指令
 * - engineering -> orca_engineering（注入視窗線索＋專有名詞救錯字）
 * - chat -> chat_casual（自然台灣口語短句＋視窗標題線索）
 * - 其他／自身視窗／空上下文 -> 沿用 baseMode（optimize / optimize_long）
 */
function classifyAppProfile(context, text = '', options = {}) {
  const baseMode = options.baseMode || 'optimize';
  const ctx = normalizeContext(context);
  const braindumpMinChars = Number.isFinite(options.braindumpMinChars)
    ? options.braindumpMinChars
    : DEFAULT_BRAINDUMP_MIN_CHARS;
  const restateEnabled = options.restateEnabled !== false;
  const selectionRewriteEnabled = options.selectionRewriteEnabled !== false;

  // 只對一般聽寫潤飾做自動路由；操作模式（summarize/condense/correct 等）不劫持
  if (baseMode !== 'optimize' && baseMode !== 'optimize_long') {
    return {
      profile: 'passthrough',
      effectiveMode: baseMode,
      restateEnabled: false,
      context: ctx,
    };
  }

  if (ctx.isSelf || (!ctx.appName && !ctx.bundleId)) {
    return {
      profile: 'default',
      effectiveMode: baseMode,
      restateEnabled: false,
      context: ctx,
    };
  }

  if (selectionRewriteEnabled && isSelectionRewriteIntent(text, ctx.selectedText)) {
    return {
      profile: 'selection_rewrite',
      effectiveMode: 'selection_rewrite',
      restateEnabled: false,
      context: ctx,
    };
  }

  const appLower = ctx.appName.toLowerCase();
  const bundleLower = ctx.bundleId.toLowerCase();
  const title = ctx.windowTitle || '';
  const textLen = typeof text === 'string' ? text.trim().length : 0;

  const isBrowser = matchesAny(appLower, BROWSER_APPS) || matchesAny(bundleLower, BROWSER_APPS);
  const isEngineering =
    matchesAny(appLower, ENGINEERING_APPS) ||
    matchesAny(bundleLower, ENGINEERING_APPS) ||
    (isBrowser && BROWSER_AI_TITLE_RE.test(title));

  if (isEngineering) {
    // 關閉 orca_braindump 強制模板改寫：長短句一律走忠實校對（orca_engineering），不加 restate 尾句
    return {
      profile: 'engineering',
      effectiveMode: 'orca_engineering',
      restateEnabled: false,
      context: ctx,
    };
  }

  const isChat =
    matchesAny(appLower, CHAT_APPS) ||
    matchesAny(bundleLower, CHAT_APPS) ||
    (isBrowser && BROWSER_CHAT_TITLE_RE.test(title));

  if (isChat) {
    return {
      profile: 'chat',
      effectiveMode: 'chat_casual',
      restateEnabled: false,
      context: ctx,
    };
  }

  return {
    profile: 'default',
    effectiveMode: baseMode,
    restateEnabled: false,
    context: ctx,
  };
}

/**
 * 確保開啟 Restate 驗收開關時，輸出尾端必定附帶 Lauren Tan 驗收句（冪等不重複）。
 */
function ensureRestateLine(text, shouldAppend) {
  const cleaned = (text || '').trim();
  if (!shouldAppend || !cleaned) return cleaned;
  if (cleaned.includes('重述理解') && cleaned.includes('等我確認再動手')) {
    return cleaned;
  }
  return `${cleaned}\n\n${RESTATE_ACCEPTANCE_LINE}`;
}

module.exports = {
  DEFAULT_BINARY_PATH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_BRAINDUMP_MIN_CHARS,
  RESTATE_ACCEPTANCE_LINE,
  ORCA_DOMAIN_GLOSSARY,
  EMPTY_CONTEXT,
  SELECTION_REWRITE_INTENT_RE,
  normalizeContext,
  captureActiveContext,
  isSelectionRewriteIntent,
  classifyAppProfile,
  ensureRestateLine,
};
