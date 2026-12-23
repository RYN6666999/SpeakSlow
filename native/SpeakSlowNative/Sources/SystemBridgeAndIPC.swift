import Foundation
import ApplicationServices
import CoreGraphics
import AudioToolbox
import Darwin

struct ActiveAppContext {
    let pid: Int32
    let bundleId: String
    let appName: String
    let windowTitle: String
    let selectedText: String
}

/// Broadcasts JSONL status events on a Unix Domain Socket (/tmp/speakslow-core.sock)
/// so any external HUD, desktop pet, or GG plugin can subscribe with 0 AppKit overhead.
final class StatusEventBroadcaster {
    private let socketPath: String
    private var serverFd: Int32 = -1
    private var clients: [Int32] = []
    private let lock = NSLock()

    init(socketPath: String) {
        self.socketPath = socketPath
    }

    func start() {
        unlink(socketPath)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxPathLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        _ = withUnsafeMutablePointer(to: &addr.sun_path.0) { ptr in
            socketPath.withCString { cstr in
                strncpy(ptr, cstr, maxPathLen)
            }
        }
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) }
        }
        guard bindRes == 0, listen(fd, 8) == 0 else {
            close(fd)
            return
        }
        chmod(socketPath, 0o600)
        self.serverFd = fd
        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let self = self, self.serverFd >= 0 {
                let cfd = accept(self.serverFd, nil, nil)
                if cfd >= 0 {
                    var nosig: Int32 = 1
                    setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
                    self.lock.lock()
                    self.clients.append(cfd)
                    self.lock.unlock()
                }
            }
        }
    }

    func emit(state: String, detail: String = "") {
        let payload: [String: Any] = [
            "ts": Int(Date().timeIntervalSince1970 * 1000),
            "state": state,
            "detail": detail
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              var line = String(data: data, encoding: .utf8) else { return }
        line.append("\n")
        let bytes = Array(line.utf8)

        lock.lock()
        var alive: [Int32] = []
        for cfd in clients {
            let written = bytes.withUnsafeBufferPointer { send(cfd, $0.baseAddress, $0.count, 0) }
            if written > 0 { alive.append(cfd) } else { close(cfd) }
        }
        clients = alive
        lock.unlock()
    }

    func stop() {
        if serverFd >= 0 {
            close(serverFd)
            serverFd = -1
        }
        lock.lock()
        for cfd in clients { close(cfd) }
        clients.removeAll()
        lock.unlock()
        unlink(socketPath)
    }
}

/// Pure CoreGraphics / Accessibility helpers (no AppKit required for headless mode!)
enum MacSystemBridge {
    static func playFeedbackSound(start: Bool) {
        // 1104 = Tink-like click, 1057 = Pop/Glass subtle cue
        AudioServicesPlaySystemSound(start ? 1104 : 1057)
    }

    /// Resolve bundleIdentifier for a PID using proc_pidpath + Bundle (zero AppKit overhead).
    static func bundleIdentifier(forPid pid: pid_t) -> String {
        guard pid > 0 else { return "" }
        var buf = [CChar](repeating: 0, count: 4096) // PROC_PIDPATHINFO_MAXSIZE
        let len = proc_pidpath(pid, &buf, UInt32(buf.count))
        guard len > 0 else { return "" }
        let execPath = String(cString: buf)
        var url = URL(fileURLWithPath: execPath)
        for _ in 0..<8 {
            if url.pathExtension == "app" {
                if let bid = Bundle(url: url)?.bundleIdentifier, !bid.isEmpty {
                    return bid
                }
                break
            }
            let parent = url.deletingLastPathComponent()
            if parent.path == url.path { break }
            url = parent
        }
        return ""
    }

    static func captureActiveContext() -> ActiveAppContext {
        let systemWide = AXUIElementCreateSystemWide()
        var focusedAppRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &focusedAppRef) == .success,
              let focusedApp = focusedAppRef else {
            return ActiveAppContext(pid: 0, bundleId: "", appName: "", windowTitle: "", selectedText: "")
        }
        let appEl = focusedApp as! AXUIElement
        var pid: pid_t = 0
        AXUIElementGetPid(appEl, &pid)
        let bundleId = bundleIdentifier(forPid: pid)

        var titleRef: CFTypeRef?
        var appName = ""
        if AXUIElementCopyAttributeValue(appEl, kAXTitleAttribute as CFString, &titleRef) == .success,
           let s = titleRef as? String {
            appName = s
        }

        var winRef: CFTypeRef?
        var windowTitle = ""
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let winEl = winRef {
            var wtRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(winEl as! AXUIElement, kAXTitleAttribute as CFString, &wtRef) == .success,
               let s = wtRef as? String {
                windowTitle = s
            }
        }

        var focusElRef: CFTypeRef?
        var selectedText = ""
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusElRef) == .success,
           let fEl = focusElRef {
            var selRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(fEl as! AXUIElement, kAXSelectedTextAttribute as CFString, &selRef) == .success,
               let s = selRef as? String {
                selectedText = s
            }
        }

        return ActiveAppContext(pid: pid, bundleId: bundleId, appName: appName, windowTitle: windowTitle, selectedText: selectedText)
    }

    private struct ClipboardItemBackup {
        let flavors: [(String, Data)]
    }

    private static func snapshotPasteboard(_ pb: Pasteboard, maxTotalBytes: Int = 16 * 1024 * 1024) -> [ClipboardItemBackup] {
        PasteboardSynchronize(pb)
        var itemCount: Int = 0
        guard PasteboardGetItemCount(pb, &itemCount) == noErr, itemCount > 0 else { return [] }
        var backups: [ClipboardItemBackup] = []
        var totalBytes = 0
        for idx in 1...itemCount {
            var itemID: PasteboardItemID?
            guard PasteboardGetItemIdentifier(pb, idx, &itemID) == noErr, let id = itemID else { continue }
            var flavorsCF: CFArray?
            guard PasteboardCopyItemFlavors(pb, id, &flavorsCF) == noErr,
                  let flavorList = flavorsCF as? [String] else { continue }
            var savedFlavors: [(String, Data)] = []
            for flavor in flavorList {
                var dataRef: CFData?
                if PasteboardCopyItemFlavorData(pb, id, flavor as CFString, &dataRef) == noErr,
                   let cfData = dataRef {
                    let d = cfData as Data
                    if totalBytes + d.count <= maxTotalBytes {
                        savedFlavors.append((flavor, d))
                        totalBytes += d.count
                    }
                }
            }
            if !savedFlavors.isEmpty {
                backups.append(ClipboardItemBackup(flavors: savedFlavors))
            }
        }
        return backups
    }

    private static func restorePasteboard(_ pb: Pasteboard, backup: [ClipboardItemBackup]) {
        guard !backup.isEmpty else { return }
        let flags = PasteboardSynchronize(pb)
        // Abort restore if user or another app modified the clipboard after our paste.
        if (flags.rawValue & PasteboardSyncFlags.modified.rawValue) != 0 { return }
        guard PasteboardClear(pb) == noErr else { return }
        for (i, item) in backup.enumerated() {
            let itemID = PasteboardItemID(bitPattern: i + 1)!
            for (flavor, data) in item.flavors {
                PasteboardPutItemFlavor(pb, itemID, flavor as CFString, data as CFData, [])
            }
        }
        PasteboardSynchronize(pb)
    }

    static func pasteText(_ text: String, autoEnter: Bool = false) {
        // Use Carbon/HIServices PasteboardRef (ApplicationServices) so we get full multi-flavor
        // backup/restore with zero AppKit overhead and zero subprocess spawning.
        var pbRef: Pasteboard?
        let hasPB = (PasteboardCreate("com.apple.pasteboard.clipboard" as CFString, &pbRef) == noErr)
        var backup: [ClipboardItemBackup] = []

        if hasPB, let pb = pbRef, let utf8Data = text.data(using: .utf8) {
            backup = snapshotPasteboard(pb)
            PasteboardClear(pb)
            PasteboardPutItemFlavor(
                pb,
                PasteboardItemID(bitPattern: 1)!,
                "public.utf8-plain-text" as CFString,
                utf8Data as CFData,
                []
            )
            PasteboardSynchronize(pb)
        } else {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/pbcopy")
            let pipe = Pipe()
            proc.standardInput = pipe
            if (try? proc.run()) != nil {
                if let data = text.data(using: .utf8) {
                    pipe.fileHandleForWriting.write(data)
                }
                try? pipe.fileHandleForWriting.close()
                proc.waitUntilExit()
            }
        }

        // Wait briefly for Right Alt/Ctrl modifier release
        let conflicting: CGEventFlags = [.maskAlternate, .maskControl, .maskShift]
        for _ in 0..<12 {
            if CGEventSource.flagsState(.hidSystemState).intersection(conflicting).isEmpty { break }
            usleep(15_000)
        }

        guard let src = CGEventSource(stateID: .combinedSessionState) else { return }
        let vKey: CGKeyCode = 9
        if let down = CGEvent(keyboardEventSource: src, virtualKey: vKey, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: vKey, keyDown: false) {
            down.flags = .maskCommand
            up.flags = .maskCommand
            down.post(tap: .cghidEventTap)
            usleep(12_000)
            up.post(tap: .cghidEventTap)
        }

        if autoEnter {
            usleep(40_000)
            let retKey: CGKeyCode = 36
            if let down = CGEvent(keyboardEventSource: src, virtualKey: retKey, keyDown: true),
               let up = CGEvent(keyboardEventSource: src, virtualKey: retKey, keyDown: false) {
                down.post(tap: .cghidEventTap)
                usleep(10_000)
                up.post(tap: .cghidEventTap)
            }
        }

        if hasPB, let pb = pbRef, !backup.isEmpty {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.35) {
                restorePasteboard(pb, backup: backup)
            }
        }
    }
}

final class HotkeyTap {
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private let targetKeyCode: Int64
    private let holdMode: Bool
    private var isTriggerDown = false
    private var isRecording = false

    var onStart: (() -> Void)?
    var onStop: (() -> Void)?
    var onCancel: (() -> Void)?

    init(trigger: String, mode: String) {
        switch trigger {
        case "ctrlRight": self.targetKeyCode = 62
        case "metaRight": self.targetKeyCode = 54
        default: self.targetKeyCode = 61 // kVK_RightOption (Right Alt)
        }
        self.holdMode = (mode == "hold")
    }

    func start() -> Bool {
        let mask = (1 << CGEventType.flagsChanged.rawValue) | (1 << CGEventType.keyDown.rawValue)
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let cb: CGEventTapCallBack = { _, type, event, userInfo in
            guard let ptr = userInfo else { return Unmanaged.passUnretained(event) }
            let mgr = Unmanaged<HotkeyTap>.fromOpaque(ptr).takeUnretainedValue()
            mgr.handleEvent(type: type, event: event)
            return Unmanaged.passUnretained(event)
        }
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: CGEventMask(mask),
            callback: cb,
            userInfo: selfPtr
        ) else {
            return false
        }
        self.tap = port
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        self.runLoopSource = src
        CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        return true
    }

    private func handleEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let port = tap { CGEvent.tapEnable(tap: port, enable: true) }
            return
        }
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if type == .keyDown && code == 53 && isRecording { // Escape
            isRecording = false
            onCancel?()
            return
        }
        guard type == .flagsChanged, code == targetKeyCode else { return }
        let flags = event.flags
        let pressed: Bool
        switch targetKeyCode {
        case 62: pressed = flags.contains(.maskControl)
        case 54: pressed = flags.contains(.maskCommand)
        default: pressed = flags.contains(.maskAlternate)
        }

        if pressed && !isTriggerDown {
            isTriggerDown = true
            if holdMode {
                isRecording = true
                onStart?()
            } else {
                isRecording.toggle()
                if isRecording { onStart?() } else { onStop?() }
            }
        } else if !pressed && isTriggerDown {
            isTriggerDown = false
            if holdMode && isRecording {
                isRecording = false
                onStop?()
            }
        }
    }
}
