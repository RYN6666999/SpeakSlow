const { BrowserWindow } = require("electron");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const path = require("path");

const DEFAULT_PORT = Number(process.env.GG_LIVE_PORT || 8788);
const BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

class GGVoiceCallManager {
  constructor(logger = null) {
    this.logger = logger;
    this.win = null;
    this.proc = null;
    this.spawnedByUs = false;
  }

  _checkHealth(timeoutMs = 1200) {
    return new Promise((resolve) => {
      const req = http.get(`${BASE_URL}/api/health`, { timeout: timeoutMs }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  _resolvePython() {
    const candidates = [
      "/Users/ryan/agent-sandbox/.venv/bin/python",
      path.join(__dirname, "..", "..", ".venv", "bin", "python"),
      "/opt/homebrew/bin/python3",
      "python3",
    ];
    for (const c of candidates) {
      if (c === "python3" || fs.existsSync(c)) return c;
    }
    return "python3";
  }

  _resolveScript() {
    const candidates = [
      path.join(__dirname, "..", "..", "gg_voice_call.py"),
      "/Users/ryan/Projects/gemini-hands-suite/companion/gg-live/gg_voice_call.py",
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  async ensureServerRunning() {
    if (await this._checkHealth()) return true;

    const py = this._resolvePython();
    const script = this._resolveScript();
    if (!fs.existsSync(script)) {
      this.logger?.error?.("GGVoiceCallManager: gg_voice_call.py not found at", script);
      return false;
    }

    if (!this.proc || this.proc.killed) {
      this.logger?.info?.("GGVoiceCallManager: starting gg_voice_call.py", { py, script });
      this.proc = spawn(py, [script], {
        cwd: path.dirname(script),
        env: { ...process.env, HOME: process.env.HOME || "/Users/ryan", GG_LIVE_PORT: String(DEFAULT_PORT) },
        stdio: "ignore",
        detached: false,
      });
      this.spawnedByUs = true;
      this.proc.on("exit", () => {
        this.proc = null;
        this.spawnedByUs = false;
      });
    }

    for (let i = 0; i < 12; i++) {
      if (await this._checkHealth(800)) return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return false;
  }

  async openWindow() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      this.win.focus();
      return this.win;
    }

    const ready = await this.ensureServerRunning();
    if (!ready) {
      this.logger?.warn?.("GGVoiceCallManager: server not ready on", BASE_URL);
    }

    this.win = new BrowserWindow({
      width: 460,
      height: 700,
      minWidth: 380,
      minHeight: 540,
      title: "GG 語音通話・御女茉莉",
      backgroundColor: "#0e1015",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    // Auto-grant microphone permission for localhost voice call UI
    this.win.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
      if (permission === "media" || permission === "audioCapture") {
        callback(true);
      } else {
        callback(false);
      }
    });

    this.win.on("closed", () => {
      this.win = null;
    });

    await this.win.loadURL(BASE_URL);
    this.win.show();
    this.win.focus();
    return this.win;
  }

  stop() {
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.close();
      } catch (_) {}
      this.win = null;
    }
    if (this.spawnedByUs && this.proc && !this.proc.killed) {
      try {
        this.proc.kill("SIGTERM");
      } catch (_) {}
      this.proc = null;
      this.spawnedByUs = false;
    }
  }
}

module.exports = GGVoiceCallManager;
