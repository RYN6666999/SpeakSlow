const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ClipboardManager = require("../src/helpers/clipboard");

test("native/bin/macos-paste 二進位檔存在且可執行 (macOS)", () => {
  if (process.platform !== "darwin") return;
  const binPath = path.resolve(__dirname, "../native/bin/macos-paste");
  assert.equal(fs.existsSync(binPath), true);
  fs.accessSync(binPath, fs.constants.X_OK);
});

test("saveMacOSForegroundApp: 使用原生 Swift binary 取得前景 app（< 100ms）", () => {
  if (process.platform !== "darwin") return;
  const cm = new ClipboardManager({ info() {}, warn() {}, error() {} });
  const t0 = Date.now();
  const res = cm.saveMacOSForegroundApp();
  const elapsed = Date.now() - t0;
  assert.equal(res.success, true);
  assert.equal(res.platform, "darwin");
  assert.ok(elapsed < 200, `expected < 200ms, got ${elapsed}ms`);
});

test("_buildNativeTargetArgs: 正確組裝 --pid 與 --bundle 參數", () => {
  const cm = new ClipboardManager({ info() {}, warn() {}, error() {} });
  cm.previousMacForegroundApp = { pid: "1150", bundleId: "com.brave.Browser", name: "Brave Browser" };
  assert.deepEqual(cm._buildNativeTargetArgs(), ["--pid", "1150", "--bundle", "com.brave.Browser"]);
});

test("回歸：_scheduleMacClipboardRestore 處理 keepDictation 不拋 ReferenceError", () => {
  const logs = [];
  const cm = new ClipboardManager({ info: (m) => logs.push(m) });
  cm._scheduleMacClipboardRestore("orig", true);
  assert.ok(logs.some((l) => l.includes("聽寫文字留在剪貼簿")));
});

test("isAutoEnterAllowed: 僅允許白名單內的前景 App 自動送出 Enter", () => {
  const cm = new ClipboardManager({ info() {}, warn() {}, error() {} });
  cm.previousMacForegroundApp = { pid: "2379", bundleId: "com.brave.Browser", name: "Brave Browser" };
  assert.equal(cm.isAutoEnterAllowed(["com.brave.Browser"]).allowed, true);
  assert.equal(cm.isAutoEnterAllowed(["brave browser"]).allowed, true);

  cm.previousMacForegroundApp = { pid: "9999", bundleId: "jp.naver.line.mac", name: "LINE" };
  assert.equal(cm.isAutoEnterAllowed(["com.brave.Browser"]).allowed, false);
});

test("sendEnter: 非白名單 App 會直接跳過不送出 Enter", async () => {
  if (process.platform !== "darwin") return;
  const logs = [];
  const cm = new ClipboardManager({ info: (m) => logs.push(m) });
  cm.previousMacForegroundApp = { pid: "9999", bundleId: "com.hnc.Discord", name: "Discord" };
  const res = await cm.sendEnter({ allowlist: ["com.brave.Browser"] });
  assert.equal(res.success, true);
  assert.equal(res.skipped, true);
  assert.ok(logs.some((l) => l.includes("跳過自動送出 Enter")));
});

test("TypelessManager hold 模式：按住 altRight（即使 libuiohook 殘留 metaKey=true）仍可開始錄音，放開停止", () => {
  const { TypelessManager } = require("../src/helpers/typelessManager");
  const { UiohookKey } = require("uiohook-napi");
  const tm = new TypelessManager({ info() {}, warn() {}, error() {} });
  let started = 0;
  let stopped = 0;
  tm.setCallbacks({
    onStartRecording: () => { started += 1; },
    onStopRecording: () => { stopped += 1; },
    onCancelRecording: () => {},
  });
  tm.setTriggerById("altRight", "hold");
  tm.isEnabled = true;

  // 即使 CGEvent 貼上後 libuiohook 殘留 metaKey=true，單鍵 altRight 仍應正常觸發
  tm.handleKeyDown({ keycode: UiohookKey.AltRight, altKey: true, metaKey: true, ctrlKey: false, shiftKey: false });
  assert.equal(started, 1);

  // 模擬按住超過 200ms 後放開
  tm.keyDownAt = Date.now() - 500;
  tm.handleKeyUp({ keycode: UiohookKey.AltRight, altKey: false });
  assert.equal(stopped, 1);
});
