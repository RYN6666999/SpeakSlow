import AppKit
import Darwin
import Foundation

final class SpeakSlowAppDelegate: NSObject, NSApplicationDelegate {
    private let engine: SpeakSlowEngine
    private var statusItem: NSStatusItem?
    private var stateMenuItem: NSMenuItem?
    private var pillPanel: NSPanel?
    private var pillLabel: NSTextField?
    private var sigTermSource: DispatchSourceSignal?
    private var sigIntSource: DispatchSourceSignal?
    private var wakeObserver: NSObjectProtocol?

    init(engine: SpeakSlowEngine) {
        self.engine = engine
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenuBar()
        installSignalHandlers()
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.engine.handleSystemWake()
        }
        engine.onStateChange = { [weak self] state, detail in
            DispatchQueue.main.async {
                self?.updateUI(state: state, detail: detail)
            }
        }
        _ = engine.startDaemon()
    }

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in
            self?.engine.shutdown()
            exit(0)
        }
        term.resume()
        self.sigTermSource = term

        signal(SIGINT, SIG_IGN)
        let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        intr.setEventHandler { [weak self] in
            self?.engine.shutdown()
            exit(0)
        }
        intr.resume()
        self.sigIntSource = intr
    }

    private func setupMenuBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.title = "🎙"
        let menu = NSMenu()
        let st = NSMenuItem(title: "聲聲慢 Native・待命中", action: nil, keyEquivalent: "")
        st.isEnabled = false
        menu.addItem(st)
        self.stateMenuItem = st
        menu.addItem(.separator())

        let reloadItem = NSMenuItem(title: "重新載入設定與詞典", action: #selector(onReload), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        let coldSettings = NSMenuItem(title: "開啟完整設定／歷史（按需啟動）", action: #selector(onOpenColdUI), keyEquivalent: ",")
        coldSettings.target = self
        menu.addItem(coldSettings)

        let voiceCall = NSMenuItem(title: "🌸 GG 語音通話（御女茉莉）", action: #selector(onOpenVoiceCall), keyEquivalent: "")
        voiceCall.target = self
        menu.addItem(voiceCall)

        menu.addItem(.separator())
        let quitItem = NSMenuItem(title: "退出聲聲慢 Native", action: #selector(onQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        self.statusItem = item
    }

    private func showPill(_ text: String, accent: NSColor) {
        if pillPanel == nil {
            let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
            let w: CGFloat = 220
            let h: CGFloat = 36
            let rect = NSRect(x: screen.midX - w / 2, y: screen.minY + 48, width: w, height: h)
            let panel = NSPanel(
                contentRect: rect,
                styleMask: [.nonactivatingPanel, .borderless],
                backing: .buffered,
                defer: false
            )
            panel.level = .floating
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.ignoresMouseEvents = true
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

            let box = NSView(frame: NSRect(x: 0, y: 0, width: w, height: h))
            box.wantsLayer = true
            box.layer?.cornerRadius = 18
            box.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.82).cgColor
            panel.contentView = box

            let label = NSTextField(labelWithString: text)
            label.alignment = .center
            label.font = .systemFont(ofSize: 13, weight: .medium)
            label.textColor = accent
            label.frame = NSRect(x: 12, y: 9, width: w - 24, height: 18)
            box.addSubview(label)

            self.pillPanel = panel
            self.pillLabel = label
        }
        pillLabel?.stringValue = text
        pillLabel?.textColor = accent
        pillPanel?.orderFrontRegardless()
    }

    private func hidePill() {
        pillPanel?.orderOut(nil)
    }

    private func updateUI(state: String, detail: String) {
        switch state {
        case "recording":
            statusItem?.button?.title = "🔴"
            stateMenuItem?.title = "錄音中…"
            showPill("🔴 錄音中（放開即貼上）", accent: .white)
        case "transcribing":
            statusItem?.button?.title = "⚡"
            stateMenuItem?.title = "Groq Whisper 辨識中…"
            showPill("⚡ 語音辨識中…", accent: .systemYellow)
        case "polishing":
            statusItem?.button?.title = "✨"
            stateMenuItem?.title = "Qwen3.8 潤飾中…"
            showPill("✨ AI 潤飾中…", accent: .systemTeal)
        case "done":
            statusItem?.button?.title = "✅"
            stateMenuItem?.title = "已貼上"
            showPill("✅ 已貼上", accent: .systemGreen)
        case "permission_required":
            statusItem?.button?.title = "⚠️"
            stateMenuItem?.title = "⚠️ 需開啟輔助使用／輸入監控權限"
            showPill("⚠️ 無法監聽右 Alt（請檢查權限）", accent: .systemOrange)
        default:
            statusItem?.button?.title = "🎙"
            stateMenuItem?.title = "聲聲慢 Native・待命中"
            hidePill()
        }
    }

    @objc private func onReload() {
        engine.reloadConfig()
    }

    @objc private func onOpenColdUI() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-g", "-n", "-a", "/Users/ryan/Projects/SpeakSlow/node_modules/electron/dist/Electron.app", "--args", "/Users/ryan/Projects/SpeakSlow"]
        try? p.run()
    }

    @objc private func onOpenVoiceCall() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/Users/ryan/Projects/SpeakSlow/.venv/bin/python3")
        p.arguments = ["/Users/ryan/Projects/SpeakSlow/gg_voice_call.py"]
        try? p.run()
    }

    @objc private func onQuit() {
        engine.shutdown()
        NSApp.terminate(nil)
    }
}

@main
struct AppKitEntry {
    static func main() {
        let args = CommandLine.arguments
        var contractPath: String? = nil
        var selfTestWav: String? = nil
        var isSelfTest = false
        var i = 1
        while i < args.count {
            if args[i] == "--contract", i + 1 < args.count {
                contractPath = args[i + 1]; i += 1
            } else if args[i] == "--self-test" {
                isSelfTest = true
                if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                    selfTestWav = args[i + 1]; i += 1
                }
            }
            i += 1
        }

        if isSelfTest {
            let engine = SpeakSlowEngine(contractPath: contractPath, soundFeedback: false)
            exit(engine.runSelfTest(wavPath: selfTestWav))
        }

        // Single-instance flock guard so duplicate launches never unlink the active socket or double-hook keys
        let lockFd = open("/tmp/speakslow-native.lock", O_CREAT | O_RDWR, 0o600)
        if lockFd < 0 || flock(lockFd, LOCK_EX | LOCK_NB) != 0 {
            fputs("SpeakSlowNative already running; exiting duplicate instance.\n", stderr)
            exit(0)
        }

        let engine = SpeakSlowEngine(contractPath: contractPath, soundFeedback: false)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = SpeakSlowAppDelegate(engine: engine)
        app.delegate = delegate
        app.run()
    }
}
