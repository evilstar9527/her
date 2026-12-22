import Foundation
import AppKit

// An event is a hint to re-read the screen, never a claim that a write is safe.
// No polling, screenshots, input monitoring or power assertion.
let output = FileHandle.standardOutput
let input = FileHandle.standardInput
func changed(_ notification: Notification) {
    if CommandLine.arguments.contains("--power") {
        let value: String
        switch notification.name {
        case NSWorkspace.willSleepNotification: value = "sleep"
        case NSWorkspace.didWakeNotification: value = "awake"
        case Notification.Name("com.apple.screenIsLocked"): value = "locked"
        default: value = "unlocked"
        }
        try? output.write(contentsOf: Data((value + "\n").utf8))
    } else { try? output.write(contentsOf: Data([10])) }
}
let screenEvents = ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"].map { Notification.Name($0) }
if CommandLine.arguments.contains("--self-test") {
    let test = NotificationCenter()
    for name in screenEvents {
        let token = test.addObserver(forName: name, object: nil, queue: nil, using: changed)
        test.post(name: name, object: nil)
        test.removeObserver(token)
    }
    exit(0)
}
if CommandLine.arguments.contains("--power") {
    _ = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main, using: changed)
}
for event in screenEvents {
    _ = DistributedNotificationCenter.default().addObserver(forName: event, object: nil, queue: .main, using: changed)
}
_ = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main, using: changed)
input.readabilityHandler = { handle in
    if handle.availableData.isEmpty { exit(0) }
}
RunLoop.main.run()
