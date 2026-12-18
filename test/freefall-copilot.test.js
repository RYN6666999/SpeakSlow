const assert = require("node:assert/strict");
const test = require("node:test");

const {
  FreefallCopilot,
  DEFAULT_FALLBACK_BUNDLE,
  isStopCommand,
  isSensitiveBlockResult,
} = require("../src/helpers/freefallCopilot");

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test("isStopCommand: 辨識中英文口語急煞詞（含標點空白），不誤殺正常長句", () => {
  for (const phrase of ["停", "停止", "取消", "算了", "先停", "別動", "stop", "CANCEL!", " 停。 ", "停止！"]) {
    assert.equal(isStopCommand(phrase), true, `預期為急煞詞: ${phrase}`);
  }
  for (const normal of ["幫我打開 Finder", "請取消勾選那個項目", "按一下停止播放", "把視窗移到左邊", "", "   "]) {
    assert.equal(isStopCommand(normal), false, `不應誤判為急煞詞: ${normal}`);
  }
});

test("isSensitiveBlockResult: 偵測敏感視窗／白名單攔截", () => {
  assert.equal(isSensitiveBlockResult({ ok: false, error: "target bundle not in eye_live_whitelist" }, 400), true);
  assert.equal(isSensitiveBlockResult({ ok: false, error: "Blocked sensitive app: com.brave.Browser" }, 400), true);
  assert.equal(isSensitiveBlockResult({ ok: false, error: "timeout" }, 500), false);
});

test("FreefallCopilot.toggle: 開啟進入連續聆聽，再按一次呼叫 /eye/cancel 並回到待機", async () => {
  const calls = [];
  const copilot = new FreefallCopilot({
    bridgeUrl: "http://127.0.0.1:7677",
    readFileSyncFn: () => "secret-token-xyz\n",
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return makeJsonResponse({ ok: true, killed: 1 });
    },
  });

  const onRes = await copilot.toggle();
  assert.equal(onRes.active, true);
  assert.equal(copilot.getState().phase, "listening");
  assert.equal(calls.length, 0);

  const offRes = await copilot.toggle();
  assert.equal(offRes.active, false);
  assert.equal(offRes.cancelled, true);
  assert.equal(copilot.getState().phase, "idle");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:7677/eye/cancel");
  assert.equal(calls[0].init.headers["X-Control-Token"], "secret-token-xyz");
  assert.equal(calls[0].init.body, "{}");
});

test("FreefallCopilot.dispatchUtterance: 派發 L2 Freefall 指令且完成後維持連續聆聽", async () => {
  const calls = [];
  const phases = [];
  const copilot = new FreefallCopilot({
    bridgeUrl: "http://127.0.0.1:7677",
    readFileSyncFn: () => "test-token-123",
    captureActiveContextFn: async () => ({
      bundleId: "md.obsidian",
      appName: "Obsidian",
      isSelf: false,
    }),
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return makeJsonResponse({ ok: true, route: "L2" });
    },
  });

  copilot.onStateChange((s) => phases.push(s.phase));
  copilot.start();

  const res = await copilot.dispatchUtterance("把左邊側欄收起來");
  assert.equal(res.ok, true);
  assert.equal(res.target_bundle, "md.obsidian");
  assert.equal(copilot.active, true);
  assert.equal(copilot.getState().phase, "listening");
  assert.deepEqual(phases, ["listening", "executing", "listening"]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:7677/eye/act");
  assert.equal(calls[0].init.headers["X-Control-Token"], "test-token-123");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, {
    task: "把左邊側欄收起來",
    layer: "L2",
    target_bundle: "md.obsidian",
    allow_live: true,
    use_skypro_shield: true,
    interrupt_previous: true,
    max_seconds: 25,
  });
});

test("FreefallCopilot.resolveTargetBundle: 前景為 SpeakSlow/Electron/空時 fallback 至 Finder", async () => {
  for (const ctx of [
    { bundleId: "com.github.Electron", appName: "Electron", isSelf: false },
    { bundleId: "com.speakslow.app", appName: "SpeakSlow", isSelf: true },
    { bundleId: "", appName: "", isSelf: false },
    null,
  ]) {
    const copilot = new FreefallCopilot({
      captureActiveContextFn: async () => ctx,
    });
    const target = await copilot.resolveTargetBundle();
    assert.equal(target, DEFAULT_FALLBACK_BUNDLE);
  }
});

test("FreefallCopilot.dispatchUtterance: 口語急煞詞直接呼叫 /eye/cancel 並關閉模式", async () => {
  const urls = [];
  const copilot = new FreefallCopilot({
    readFileSyncFn: () => "tok",
    fetchFn: async (url) => {
      urls.push(url);
      return makeJsonResponse({ ok: true });
    },
  });

  copilot.start();
  const res = await copilot.dispatchUtterance("停止！");
  assert.equal(res.ok, true);
  assert.equal(res.stopped, true);
  assert.equal(res.reason, "voice_stop");
  assert.equal(copilot.active, false);
  assert.equal(copilot.getState().phase, "idle");
  assert.deepEqual(urls, ["http://127.0.0.1:7677/eye/cancel"]);
});

test("FreefallCopilot.dispatchUtterance: 中途插話會 abort 前一筆請求且不被過期回應覆蓋", async () => {
  let firstAborted = false;
  let resolveSecond;
  let callIndex = 0;

  const copilot = new FreefallCopilot({
    readFileSyncFn: () => "tok",
    captureActiveContextFn: async () => ({ bundleId: "com.apple.Notes", isSelf: false }),
    fetchFn: (_url, init) => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            firstAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return new Promise((resolve) => {
        resolveSecond = () => resolve(makeJsonResponse({ ok: true }));
      });
    },
  });

  copilot.start();
  const p1 = copilot.dispatchUtterance("打開第一篇筆記");
  await new Promise((r) => setTimeout(r, 10));

  const p2 = copilot.dispatchUtterance("改開第二篇筆記");
  const r1 = await p1;
  assert.equal(firstAborted, true);
  assert.equal(r1.aborted, true);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof resolveSecond, "function");
  resolveSecond();
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(copilot.getState().lastTranscript, "改開第二篇筆記");
  assert.equal(copilot.getState().phase, "listening");
});

test("FreefallCopilot.dispatchUtterance: 敏感視窗攔截顯示 blocked 狀態並維持連續聆聽", async () => {
  const copilot = new FreefallCopilot({
    readFileSyncFn: () => "tok",
    statusResetMs: 0,
    captureActiveContextFn: async () => ({ bundleId: "com.brave.Browser", isSelf: false }),
    fetchFn: async () =>
      makeJsonResponse({ ok: false, error: "Blocked sensitive app: com.brave.Browser" }, 400),
  });

  copilot.start();
  const res = await copilot.dispatchUtterance("點擊登入按鈕");
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(copilot.active, true);
  assert.equal(copilot.getState().phase, "blocked");
  assert.match(copilot.getState().lastStatusText, /敏感視窗/);
});

test("FreefallCopilot: Token 絕不外洩到 state 或 logger", async () => {
  const SECRET = "super-secret-control-token-9999";
  const logs = [];
  const logger = {
    info: (...args) => logs.push(JSON.stringify(args)),
    warn: (...args) => logs.push(JSON.stringify(args)),
    error: (...args) => logs.push(JSON.stringify(args)),
  };

  const copilot = new FreefallCopilot({
    readFileSyncFn: () => SECRET,
    logger,
    captureActiveContextFn: async () => ({ bundleId: "com.apple.finder", isSelf: false }),
    fetchFn: async () => makeJsonResponse({ ok: true }),
  });

  copilot.start();
  await copilot.dispatchUtterance("打開下載資料夾");
  await copilot.cancel();

  const stateJson = JSON.stringify(copilot.getState());
  const allLogs = logs.join("\n");
  assert.equal(stateJson.includes(SECRET), false);
  assert.equal(allLogs.includes(SECRET), false);
});
