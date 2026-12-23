import Foundation
import Darwin

@main
struct HeadlessEntry {
    static func main() {
        let args = CommandLine.arguments
        var contractPath: String? = nil
        var selfTestWav: String? = nil
        var isSelfTest = false

        var i = 1
        while i < args.count {
            switch args[i] {
            case "--contract":
                if i + 1 < args.count { contractPath = args[i + 1]; i += 1 }
            case "--self-test":
                isSelfTest = true
                if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                    selfTestWav = args[i + 1]
                    i += 1
                }
            default:
                break
            }
            i += 1
        }

        let engine = SpeakSlowEngine(contractPath: contractPath, soundFeedback: true)

        if isSelfTest {
            exit(engine.runSelfTest(wavPath: selfTestWav))
        }

        signal(SIGINT) { _ in CFRunLoopStop(CFRunLoopGetMain()) }
        signal(SIGTERM) { _ in CFRunLoopStop(CFRunLoopGetMain()) }

        _ = engine.startDaemon()
        CFRunLoopRun()
        engine.shutdown()
    }
}
