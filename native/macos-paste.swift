import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct FrontmostInfo: Codable {
    let pid: Int32
    let bundleId: String
    let appName: String
}

func emitFrontmost() {
    let encoder = JSONEncoder()
    guard let app = NSWorkspace.shared.frontmostApplication else {
        print("{\"pid\":0,\"bundleId\":\"\",\"appName\":\"\"}")
        return
    }
    let info = FrontmostInfo(
        pid: app.processIdentifier,
        bundleId: app.bundleIdentifier ?? "",
        appName: app.localizedName ?? ""
    )
    if let data = try? encoder.encode(info),
       let json = String(data: data, encoding: .utf8) {
        print(json)
    } else {
        print("{\"pid\":0,\"bundleId\":\"\",\"appName\":\"\"}")
    }
}

func activateIfNeeded(pid: Int32?, bundleId: String?) {
    let currentPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    if let targetPid = pid, targetPid > 0 {
        if currentPid == targetPid {
            return
        }
        if let app = NSRunningApplication(processIdentifier: targetPid) {
            app.activate()
            usleep(18_000)
            return
        }
    }
    if let bid = bundleId, !bid.isEmpty {
        let currentBid = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
        if currentBid == bid {
            return
        }
        if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first {
            app.activate()
            usleep(18_000)
        }
    }
}

func postCmdKey(virtualKey: CGKeyCode) -> Bool {
    guard AXIsProcessTrusted() else {
        fputs("AXIsProcessTrusted=false\n", stderr)
        return false
    }
    let source = CGEventSource(stateID: .hidSystemState)
    let cmdKey: CGKeyCode = 55 // kVK_Command (Left Command)

    guard let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: cmdKey, keyDown: true),
          let keyDown = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: false),
          let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: cmdKey, keyDown: false) else {
        return false
    }

    cmdDown.flags = .maskCommand
    keyDown.flags = .maskCommand
    keyUp.flags = .maskCommand
    cmdUp.flags = []

    cmdDown.post(tap: .cghidEventTap)
    usleep(3_000)
    keyDown.post(tap: .cghidEventTap)
    usleep(5_000)
    keyUp.post(tap: .cghidEventTap)
    usleep(3_000)
    cmdUp.post(tap: .cghidEventTap)
    usleep(4_000)
    return true
}

func postPlainKey(virtualKey: CGKeyCode) -> Bool {
    guard AXIsProcessTrusted() else {
        fputs("AXIsProcessTrusted=false\n", stderr)
        return false
    }
    let source = CGEventSource(stateID: .hidSystemState)
    guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: false) else {
        return false
    }
    keyDown.flags = []
    keyUp.flags = []
    keyDown.post(tap: .cghidEventTap)
    usleep(5_000)
    keyUp.post(tap: .cghidEventTap)
    usleep(4_000)
    return true
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "paste"

var targetPid: Int32? = nil
var targetBundle: String? = nil

var i = 1
while i < args.count {
    if args[i] == "--pid", i + 1 < args.count {
        targetPid = Int32(args[i + 1])
        i += 2
    } else if args[i] == "--bundle", i + 1 < args.count {
        targetBundle = args[i + 1]
        i += 2
    } else {
        i += 1
    }
}

switch cmd {
case "frontmost":
    emitFrontmost()
    exit(0)
case "paste":
    activateIfNeeded(pid: targetPid, bundleId: targetBundle)
    if postCmdKey(virtualKey: 9) {
        exit(0)
    } else {
        fputs("CGEvent paste failed\n", stderr)
        exit(1)
    }
case "enter":
    activateIfNeeded(pid: targetPid, bundleId: targetBundle)
    if postPlainKey(virtualKey: 36) {
        exit(0)
    } else {
        fputs("CGEvent enter failed\n", stderr)
        exit(1)
    }
default:
    fputs("Usage: macos-paste <frontmost|paste|enter> [--pid <pid>] [--bundle <bundleId>]\n", stderr)
    exit(2)
}
