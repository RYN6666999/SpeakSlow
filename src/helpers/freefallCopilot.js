const fs = require("fs");
const os = require("os");
const path = require("path");
const { captureActiveContext } = require("./activeContext");

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:7677";
const DEFAULT_TOKEN_PATH = path.join(os.homedir(), ".gemini-hands", "control.token");
const DEFAULT_FALLBACK_BUNDLE = "com.apple.finder";
const DEFAULT_MAX_SECONDS = 25;
const DEFAULT_CANCEL_TIMEOUT_MS = 4000;
const DEFAULT_STATUS_RESET_MS = 2500;

const STOP_KEYWORDS = new Set([
  "停",
  "停止",
  "取消",
  "算了",
  "先停",
  "別動",
  "不要動",
  "停下來",
  "stop",
  "cancel",
  "abort",
]);

const SENSITIVE_BLOCK_RE =
  /sensitive|whitelist|blocked|forbidden|not[\s_-]?allowed|browser|敏感|白名單|封鎖|禁區|保護/i;

function normalizeUtterance(text) {
  if (typeof text !== "string") return "";
  return text.trim();
}

function stripPunctuationAndSpaces(text) {
  return normalizeUtterance(text)
    .replace(/[\s，,。\.！!？?、；;：:「」『』"'()（）~～]+/g, "")
    .toLowerCase();
}

function isStopCommand(text) {
  const cleaned = stripPunctuationAndSpaces(text);
  if (!cleaned) return false;
  return STOP_KEYWORDS.has(cleaned);
}

function isSensitiveBlockResult(data, statusCode) {
  if (data && (data.blocked === true || data.reason === "sensitive_app" || data.reason === "not_whitelisted")) {
    return true;
  }
  const msg = [
    data && data.error,
    data && data.message,
    data && data.reason,
    data && data.detail,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ");
  if (msg && SENSITIVE_BLOCK_RE.test(msg)) {
    return true;
  }
  return statusCode === 403;
}

function isSelfBundle(ctx) {
  if (!ctx) return true;
  if (ctx.isSelf) return true;
  const bundle = (ctx.bundleId || "").toLowerCase();
  const appName = (ctx.appName || "").toLowerCase();
  if (!bundle) return true;
  return (
    bundle.includes("speakslow") ||
    bundle === "com.github.electron" ||
    appName === "electron" ||
    appName === "speakslow" ||
    appName === "聲聲慢"
  );
}

class FreefallCopilot {
  constructor(options = {}) {
    this.bridgeUrl = (options.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    this.tokenPath = options.tokenPath || DEFAULT_TOKEN_PATH;
    this.fallbackBundle = options.fallbackBundle || DEFAULT_FALLBACK_BUNDLE;
    this.maxSeconds = Number.isFinite(options.maxSeconds) ? options.maxSeconds : DEFAULT_MAX_SECONDS;
    this.cancelTimeoutMs = Number.isFinite(options.cancelTimeoutMs)
      ? options.cancelTimeoutMs
      : DEFAULT_CANCEL_TIMEOUT_MS;
    this.statusResetMs = Number.isFinite(options.statusResetMs)
      ? options.statusResetMs
      : DEFAULT_STATUS_RESET_MS;
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.captureActiveContextFn = options.captureActiveContextFn || captureActiveContext;
    this.readFileSyncFn = options.readFileSyncFn || fs.readFileSync;
    this.logger = options.logger || null;

    this.active = false;
    this.phase = "idle"; // 'idle' | 'listening' | 'transcribing' | 'executing' | 'blocked' | 'error'
    this.lastTranscript = "";
    this.lastStatusText = "待機";
    this.lastTargetBundle = "";
    this.lastError = "";
    this.updatedAt = Date.now();

    this._dispatchSeq = 0;
    this._activeController = null;
    this._resetTimer = null;
    this._listeners = new Set();
  }

  getState() {
    return {
      active: this.active,
      phase: this.phase,
      lastTranscript: this.lastTranscript,
      lastStatusText: this.lastStatusText,
      lastTargetBundle: this.lastTargetBundle,
      lastError: this.lastError,
      updatedAt: this.updatedAt,
    };
  }

  onStateChange(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _clearResetTimer() {
    if (this._resetTimer) {
      clearTimeout(this._resetTimer);
      this._resetTimer = null;
    }
  }

  _emitState() {
    this.updatedAt = Date.now();
    const snapshot = this.getState();
    for (const listener of this._listeners) {
      try {
        listener(snapshot);
      } catch (e) {
        // 單一監聽器錯誤不應影響狀態機
      }
    }
  }

  _scheduleReturnToListening(seq) {
    this._clearResetTimer();
    if (!this.active || this.statusResetMs <= 0) return;
    this._resetTimer = setTimeout(() => {
      this._resetTimer = null;
      if (!this.active || seq !== this._dispatchSeq) return;
      this.phase = "listening";
      this.lastStatusText = "聆聽中...";
      this.lastError = "";
      this._emitState();
    }, this.statusResetMs);
    if (typeof this._resetTimer.unref === "function") {
      this._resetTimer.unref();
    }
  }

  _log(level, msg, extra) {
    if (this.logger && typeof this.logger[level] === "function") {
      if (extra !== undefined) {
        this.logger[level](`[CoPilot] ${msg}`, extra);
      } else {
        this.logger[level](`[CoPilot] ${msg}`);
      }
    }
  }

  readToken() {
    try {
      const raw = this.readFileSyncFn(this.tokenPath, "utf8");
      return typeof raw === "string" ? raw.trim() : "";
    } catch {
      return "";
    }
  }

  async resolveTargetBundle(explicitBundle = "") {
    if (typeof explicitBundle === "string" && explicitBundle.trim()) {
      return explicitBundle.trim();
    }
    try {
      const ctx = await this.captureActiveContextFn();
      if (!isSelfBundle(ctx)) {
        return ctx.bundleId.trim();
      }
    } catch {
      // 靜默降級
    }
    return this.fallbackBundle;
  }

  start() {
    this._clearResetTimer();
    this.active = true;
    this.phase = "listening";
    this.lastStatusText = "聆聽中...";
    this.lastError = "";
    this._log("info", "啟動連續語音副駕駛模式");
    this._emitState();
    return { success: true, active: true, state: this.getState() };
  }

  setTranscribing() {
    if (!this.active) return;
    if (this.phase === "executing") return;
    this.phase = "transcribing";
    this.lastStatusText = "辨識語音中...";
    this._emitState();
  }

  restoreListeningIfActive() {
    if (!this.active) return;
    if (this.phase === "transcribing") {
      this.phase = "listening";
      this.lastStatusText = "聆聽中...";
      this._emitState();
    }
  }

  async toggle() {
    if (this.active) {
      const res = await this.cancel({ deactivate: true, reason: "toggle_off" });
      return { success: true, active: false, cancelled: true, bridgeResult: res.bridgeResult, state: this.getState() };
    }
    return this.start();
  }

  async dispatchUtterance(text, options = {}) {
    const cleaned = normalizeUtterance(text);
    if (!cleaned) {
      this.restoreListeningIfActive();
      return { ok: false, skipped: true, reason: "empty", state: this.getState() };
    }

    if (!this.active && !options.force) {
      return { ok: false, skipped: true, reason: "inactive", state: this.getState() };
    }

    this._clearResetTimer();
    this.lastTranscript = cleaned;

    // 口語急煞詞：立即秒停 Freefall 並關閉連續收音
    if (isStopCommand(cleaned)) {
      this._log("info", "偵測到口語急煞詞，執行秒停", { transcript: cleaned });
      const cancelRes = await this.cancel({ deactivate: true, reason: "voice_stop" });
      return {
        ok: true,
        stopped: true,
        reason: "voice_stop",
        bridgeResult: cancelRes.bridgeResult,
        state: this.getState(),
      };
    }

    // 中斷上一筆尚未回傳的請求（插話打斷）
    if (this._activeController) {
      try {
        this._activeController.abort();
      } catch {
        // ignore
      }
      this._activeController = null;
    }

    const seq = ++this._dispatchSeq;
    const token = this.readToken();
    if (!token) {
      this.phase = this.active ? "error" : "idle";
      this.lastStatusText = "找不到 Bridge Token";
      this.lastError = "missing_bridge_token";
      this._log("warn", "缺少 Bridge control.token，無法派發指令");
      this._emitState();
      this._scheduleReturnToListening(seq);
      return { ok: false, error: "missing_bridge_token", state: this.getState() };
    }

    const targetBundle = await this.resolveTargetBundle(options.targetBundle);
    if (seq !== this._dispatchSeq) {
      return { ok: false, aborted: true, state: this.getState() };
    }

    this.phase = "executing";
    this.lastTargetBundle = targetBundle;
    this.lastStatusText = `執行中（${targetBundle.split(".").pop() || targetBundle}）`;
    this.lastError = "";
    this._emitState();

    const controller = new AbortController();
    this._activeController = controller;

    const payload = {
      task: cleaned,
      layer: "L2",
      target_bundle: targetBundle,
      allow_live: true,
      use_skypro_shield: true,
      interrupt_previous: true,
      max_seconds: this.maxSeconds,
    };

    try {
      this._log("info", "派發指令至 Bridge /eye/act", {
        target_bundle: targetBundle,
        task_len: cleaned.length,
      });

      const response = await this.fetchFn(`${this.bridgeUrl}/eye/act`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Control-Token": token,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (seq !== this._dispatchSeq) {
        return { ok: false, aborted: true, state: this.getState() };
      }

      if (!response.ok || (data && data.ok === false)) {
        const errMsg = (data && (data.error || data.message)) || `HTTP ${response.status}`;
        if (isSensitiveBlockResult(data, response.status)) {
          this.phase = this.active ? "blocked" : "idle";
          this.lastStatusText = "🛡️ 敏感視窗已保護";
          this.lastError = errMsg;
          this._log("info", "目標視窗受敏感 App 防護攔截", { target_bundle: targetBundle });
          this._emitState();
          this._scheduleReturnToListening(seq);
          return {
            ok: false,
            blocked: true,
            error: errMsg,
            target_bundle: targetBundle,
            data,
            state: this.getState(),
          };
        }

        this.phase = this.active ? "error" : "idle";
        this.lastStatusText = "執行失敗";
        this.lastError = errMsg;
        this._log("warn", "Bridge /eye/act 回傳失敗", { status: response.status, error: errMsg });
        this._emitState();
        this._scheduleReturnToListening(seq);
        return {
          ok: false,
          error: errMsg,
          target_bundle: targetBundle,
          data,
          state: this.getState(),
        };
      }

      // 執行完成不關模式：維持連續聆聽
      this.phase = this.active ? "listening" : "idle";
      this.lastStatusText = this.active ? "完成，繼續聆聽..." : "待機";
      this.lastError = "";
      this._emitState();

      return {
        ok: true,
        target_bundle: targetBundle,
        data,
        state: this.getState(),
      };
    } catch (err) {
      if (err && err.name === "AbortError") {
        return { ok: false, aborted: true, state: this.getState() };
      }
      if (seq !== this._dispatchSeq) {
        return { ok: false, aborted: true, state: this.getState() };
      }
      const errMsg = (err && err.message) || String(err);
      this.phase = this.active ? "error" : "idle";
      this.lastStatusText = "Bridge 連線失敗";
      this.lastError = errMsg;
      this._log("warn", "Bridge /eye/act 請求異常", { error: errMsg });
      this._emitState();
      this._scheduleReturnToListening(seq);
      return { ok: false, error: errMsg, state: this.getState() };
    } finally {
      if (this._activeController === controller) {
        this._activeController = null;
      }
    }
  }

  async cancel(options = {}) {
    const deactivate = options.deactivate !== false;
    this._clearResetTimer();
    this._dispatchSeq += 1;

    if (this._activeController) {
      try {
        this._activeController.abort();
      } catch {
        // ignore
      }
      this._activeController = null;
    }

    if (deactivate) {
      this.active = false;
      this.phase = "idle";
      this.lastStatusText = options.reason === "voice_stop" ? "已口語急煞" : "待機";
      this.lastError = "";
    }
    this._emitState();

    const token = this.readToken();
    if (!token) {
      return {
        ok: true,
        cancelled: true,
        bridgeResult: { ok: false, error: "missing_bridge_token" },
        state: this.getState(),
      };
    }

    const cancelController = new AbortController();
    const timer = setTimeout(() => {
      try {
        cancelController.abort();
      } catch {
        // ignore
      }
    }, this.cancelTimeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    let bridgeResult = { ok: false };
    try {
      this._log("info", "呼叫 Bridge /eye/cancel 秒停 Freefall");
      const res = await this.fetchFn(`${this.bridgeUrl}/eye/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Control-Token": token,
        },
        body: JSON.stringify({}),
        signal: cancelController.signal,
      });
      try {
        bridgeResult = await res.json();
      } catch {
        bridgeResult = { ok: res.ok, status: res.status };
      }
    } catch (err) {
      bridgeResult = { ok: false, error: (err && err.message) || String(err) };
      this._log("warn", "Bridge /eye/cancel 呼叫異常", { error: bridgeResult.error });
    } finally {
      clearTimeout(timer);
    }

    return {
      ok: true,
      cancelled: true,
      bridgeResult,
      state: this.getState(),
    };
  }
}

module.exports = {
  FreefallCopilot,
  DEFAULT_BRIDGE_URL,
  DEFAULT_TOKEN_PATH,
  DEFAULT_FALLBACK_BUNDLE,
  DEFAULT_MAX_SECONDS,
  STOP_KEYWORDS,
  isStopCommand,
  isSensitiveBlockResult,
  isSelfBundle,
};
