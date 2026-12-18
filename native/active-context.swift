import AppKit
import ApplicationServices
import Foundation

struct ActiveContextPayload: Codable {
    let bundleId: String
    let appName: String
    let windowTitle: String
    let selectedText: String
    let isSelf: Bool
}

func emit(_ payload: ActiveContextPayload) {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(payload),
       let json = String(data: data, encoding: .utf8) {
        print(json)
    } else {
        print("{\"bundleId\":\"\",\"appName\":\"\",\"windowTitle\":\"\",\"selectedText\":\"\",\"isSelf\":false}")
    }
}

guard let frontApp = NSWorkspace.shared.frontmostApplication else {
    emit(ActiveContextPayload(bundleId: "", appName: "", windowTitle: "", selectedText: "", isSelf: false))
    exit(0)
}

let bundleId = frontApp.bundleIdentifier ?? ""
let appName = frontApp.localizedName ?? ""
let selfBundle = Bundle.main.bundleIdentifier ?? ""
let lowerBundle = bundleId.lowercased()
let lowerName = appName.lowercased()
let isSelf = (!selfBundle.isEmpty && bundleId == selfBundle)
    || lowerBundle.contains("speakslow")
    || lowerName.contains("speakslow")
    || lowerName.contains("聲聲慢")

var windowTitle = ""
var selectedText = ""

if AXIsProcessTrusted() {
    let appElement = AXUIElementCreateApplication(frontApp.processIdentifier)

    var focusedWindowRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindowRef) == .success,
       let focusedWindow = focusedWindowRef {
        var titleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(focusedWindow as! AXUIElement, kAXTitleAttribute as CFString, &titleRef) == .success,
           let title = titleRef as? String {
            windowTitle = title
        }
    }

    var focusedUIElementRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedUIElementRef) == .success,
       let focusedUIElement = focusedUIElementRef {
        var selectedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(focusedUIElement as! AXUIElement, kAXSelectedTextAttribute as CFString, &selectedRef) == .success,
           let sel = selectedRef as? String {
            let trimmed = sel.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                selectedText = String(trimmed.prefix(500))
            }
        }
    }
}

emit(ActiveContextPayload(
    bundleId: bundleId,
    appName: appName,
    windowTitle: windowTitle,
    selectedText: selectedText,
    isSelf: isSelf
))
