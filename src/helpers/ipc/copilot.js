const { ipcMain } = require("electron");

module.exports = function register(ctx) {
  const getCopilot = () => ctx.freefallCopilot;

  const broadcastState = (state) => {
    const win = ctx.windowManager && ctx.windowManager.copilotWindow;
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send("copilot-state-changed", state);
      } catch {
        // ignore
      }
    }
  };

  const copilot = getCopilot();
  if (copilot && typeof copilot.onStateChange === "function") {
    copilot.onStateChange(broadcastState);
  }

  ipcMain.handle("copilot-get-state", () => {
    const c = getCopilot();
    if (!c) return { active: false, phase: "idle", lastStatusText: "未初始化" };
    return c.getState();
  });

  ipcMain.handle("copilot-toggle", async () => {
    const c = getCopilot();
    if (!c) return { success: false, error: "Co-Pilot 未初始化" };
    return await c.toggle();
  });

  ipcMain.handle("copilot-dispatch", async (_event, text, options = {}) => {
    const c = getCopilot();
    if (!c) return { ok: false, error: "Co-Pilot 未初始化" };
    return await c.dispatchUtterance(text, options);
  });

  ipcMain.handle("copilot-cancel", async (_event, options = {}) => {
    const c = getCopilot();
    if (!c) return { ok: false, error: "Co-Pilot 未初始化" };
    return await c.cancel(options);
  });

  // 共用現有 paraformer-zh（0 額外記憶體、不落地 WAV）轉錄單句後立刻派發給 Freefall
  ipcMain.handle("copilot-transcribe-utterance", async (_event, audioData) => {
    const c = getCopilot();
    if (!c) return { ok: false, error: "Co-Pilot 未初始化" };
    if (!c.active) return { ok: false, skipped: true, reason: "inactive" };
    if (!ctx.sherpaManager) return { ok: false, error: "Sherpa 未初始化" };

    try {
      c.setTranscribing();
      const result = await ctx.sherpaManager.transcribeAudio(audioData, { no_persist: true });
      const text = result && typeof result.text === "string" ? result.text.trim() : "";
      if (!text) {
        c.restoreListeningIfActive();
        return { ok: false, skipped: true, reason: "empty_transcript" };
      }
      const dispatchRes = await c.dispatchUtterance(text);
      return { ...dispatchRes, transcript: text };
    } catch (error) {
      c.restoreListeningIfActive();
      ctx.logger && ctx.logger.warn && ctx.logger.warn("[CoPilot] 單句辨識失敗:", error.message);
      return { ok: false, error: error.message };
    }
  });
};
