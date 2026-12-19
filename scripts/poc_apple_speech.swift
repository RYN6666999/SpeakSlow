#!/usr/bin/env swift
import Foundation
import Speech
import Darwin

func residentMemoryMB() -> Double {
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
    let kerr = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
        }
    }
    guard kerr == KERN_SUCCESS else { return -1.0 }
    return Double(info.resident_size) / (1024.0 * 1024.0)
}

let t0 = DispatchTime.now().uptimeNanoseconds
let zhTW = Locale(identifier: "zh-TW")
let enUS = Locale(identifier: "en-US")
let recZH = SFSpeechRecognizer(locale: zhTW)
let recEN = SFSpeechRecognizer(locale: enUS)
let t1 = DispatchTime.now().uptimeNanoseconds
let initMs = Double(t1 - t0) / 1_000_000.0

print("macOS version: \(ProcessInfo.processInfo.operatingSystemVersionString)")
print(String(format: "SFSpeechRecognizer init: %.2f ms | RSS: %.2f MB", initMs, residentMemoryMB()))
print("zh-TW available: \(recZH?.isAvailable ?? false) | onDevice: \(recZH?.supportsOnDeviceRecognition ?? false)")
print("en-US available: \(recEN?.isAvailable ?? false) | onDevice: \(recEN?.supportsOnDeviceRecognition ?? false)")
print("Auth status: \(SFSpeechRecognizer.authorizationStatus().rawValue) (0=notDetermined, 1=denied, 2=restricted, 3=authorized)")

if #available(macOS 26.0, *) {
    print("macOS 26+ SpeechAnalyzer runtime check: AVAILABLE")
} else {
    print("macOS 26+ SpeechAnalyzer runtime check: NOT AVAILABLE")
}
