import Darwin
import Foundation
import IOKit
import IOKit.ps

func lidStateDirectory() throws -> URL {
    let directory: URL
    if let root = ProcessInfo.processInfo.environment["OMPWS_DATA_DIR"], !root.isEmpty {
        directory = URL(fileURLWithPath: root, isDirectory: true)
            .appendingPathComponent("Vecway-Lid", isDirectory: true)
    } else {
        directory = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Vecway-Lid", isDirectory: true)
    }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    var info = stat()
    guard lstat(directory.path, &info) == 0, info.st_uid == getuid(),
          info.st_mode & S_IFMT == S_IFDIR, info.st_mode & 0o077 == 0 else {
        throw LidFailure("Vecway’s lid recovery directory is not private to this Mac user.")
    }
    return directory
}

func lidWithPowerLock<T>(in directory: URL, _ body: () throws -> T) throws -> T? {
    let fd = open(directory.appendingPathComponent("power.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw LidFailure("Cannot open the lid recovery lock.") }
    defer { close(fd) }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
        if errno == EWOULDBLOCK { return nil }
        throw LidFailure("Cannot acquire the lid recovery lock.")
    }
    return try body()
}

private enum LidPowerSetting: String, Codable, CaseIterable {
    case low = "lowpowermode"
    case sleep = "disablesleep"

    func arguments(_ value: Bool) -> [String] {
        [self == .low ? "-b" : "-a", rawValue, value ? "1" : "0"]
    }

    func currentValue() throws -> Bool? {
        let output = try lidPowerCommand("/usr/bin/pmset", self == .low ? ["-g", "custom"] : ["-g"])
        if self == .sleep { return lidParseSleepDisabled(output) }
        switch lidParseBatteryPowerMode(output) {
        case .low?: return true
        case .automatic?, .high?: return false
        case nil: return nil
        }
    }

    func write(_ value: Bool) throws {
        _ = try lidPowerCommand("/usr/bin/sudo", ["-k", "-n", "--", "/usr/bin/pmset"] + arguments(value))
        guard try currentValue() == value else {
            throw LidFailure("macOS did not confirm \(rawValue) was \(value ? "enabled" : "disabled").")
        }
    }
}

private func lidPowerCommand(_ executable: String, _ arguments: [String]) throws -> String {
    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL": "C"]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    try process.run()
    // Read before wait: a full output pipe must not keep the command alive.
    let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw LidFailure(text.isEmpty ? "\(process.executableURL!.lastPathComponent) failed (\(process.terminationStatus))." : text)
    }
    return text
}

struct LidPowerAuthorization {
    private static var path: String { "/private/etc/sudoers.d/vecway-lid-\(getuid())" }

    static var installed: Bool {
        var info = stat()
        return lstat(path, &info) == 0 && info.st_uid == 0
            && info.st_mode & S_IFMT == S_IFREG && info.st_mode & 0o022 == 0
    }

    static func update(_ enabled: Bool) throws {
        guard enabled != installed else { return }
        let directory = try lidStateDirectory()
        let result: Void? = try lidWithPowerLock(in: directory) {
            let script: String
            if enabled {
                let commands = LidPowerSetting.allCases.flatMap { setting in
                    [false, true].map { "/usr/bin/pmset " + setting.arguments($0).joined(separator: " ") }
                }
                let rule = "#\(getuid()) ALL=(root) NOPASSWD: " + commands.joined(separator: ", ")
                script = """
                set -eu
                /bin/mkdir -p /private/etc/sudoers.d
                stage=$(/usr/bin/mktemp /private/etc/sudoers.d/.vecway-lid.XXXXXXXX)
                trap '/bin/rm -f "$stage"' EXIT
                /usr/bin/printf '%s\\n' '\(rule)' > "$stage"
                /usr/sbin/chown root:wheel "$stage"
                /bin/chmod 0440 "$stage"
                /usr/sbin/visudo -cf "$stage"
                /bin/mv -f "$stage" '\(path)'
                """
            } else {
                script = "/bin/rm -f '\(path)'"
            }
            _ = try lidPowerCommand("/usr/bin/osascript", ["-e", """
                on run argv
                    do shell script (item 1 of argv) with administrator privileges
                end run
                """, "--", script])
            guard installed == enabled else { throw LidFailure("The lid authorization did not change.") }
            if enabled {
                for setting in LidPowerSetting.allCases {
                    for value in [false, true] {
                        _ = try lidPowerCommand("/usr/bin/sudo", ["-k", "-n", "-l", "--", "/usr/bin/pmset"] + setting.arguments(value))
                    }
                }
            }
        }
        guard result != nil else { throw LidFailure("Stop the lid session in the other Vecway window first.") }
    }
}

private struct LidPowerJournal {
    let file: URL
    private var owned: Set<LidPowerSetting>

    init(in directory: URL) throws {
        file = directory.appendingPathComponent("power.plist")
        do { owned = try PropertyListDecoder().decode(Set<LidPowerSetting>.self, from: Data(contentsOf: file)) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            owned = []
        }
    }

    private mutating func record(_ setting: LidPowerSetting, _ changed: Bool) throws {
        var next = owned
        if changed { next.insert(setting) } else { next.remove(setting) }
        if next.isEmpty {
            try FileManager.default.removeItem(at: file)
        } else {
            try PropertyListEncoder().encode(next).write(to: file, options: .atomic)
        }
        owned = next
    }

    mutating func enable(_ setting: LidPowerSetting) throws {
        let current: Bool?
        if setting == .low {
            let mode = lidParseBatteryPowerMode(try lidPowerCommand("/usr/bin/pmset", ["-g", "custom"]))
            guard mode != .high else { throw LidFailure("Battery High Power Mode was left unchanged.") }
            current = mode.map { $0 == .low }
        } else {
            current = try setting.currentValue()
        }
        guard let current else {
            throw LidFailure("The current \(setting.rawValue) setting could not be read; it was left unchanged.")
        }
        guard !current else { return }
        try record(setting, true)
        try setting.write(true)
    }

    mutating func restore(_ setting: LidPowerSetting) throws {
        guard owned.contains(setting) else { return }
        let current = try setting.currentValue()
        if current == true { try setting.write(false) }
        // An explicitly different mode, including High Power, is no longer ours to restore.
        if current == nil { throw LidFailure("\(setting.rawValue) could not be read for recovery.") }
        try record(setting, false)
    }

    mutating func restore() throws {
        var errors: [String] = []
        for setting in [LidPowerSetting.sleep, .low] {
            do { try restore(setting) } catch { errors.append(error.localizedDescription) }
        }
        if !errors.isEmpty { throw LidFailure(errors.joined(separator: "\n")) }
    }
}

func lidRecoverPending(in directory: URL) throws -> Bool {
    let recovered: Void? = try lidWithPowerLock(in: directory) {
        try lidRestoreAll(in: directory)
    }
    return recovered != nil
}

private func lidRestoreAll(in directory: URL) throws {
    var errors: [String] = []
    do {
        var journal = try LidPowerJournal(in: directory)
        try journal.restore()
    } catch { errors.append(error.localizedDescription) }
    do { try lidRecoverUtilities() } catch { errors.append(error.localizedDescription) }
    if !errors.isEmpty { throw LidFailure(errors.joined(separator: "\n")) }
}

struct LidPowerSample {
    var closed = false
    var canReadLid = false
    var battery = -1
    var onBattery = false
    let thermal = ProcessInfo.processInfo.thermalState

    init() {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        if service != IO_OBJECT_NULL {
            defer { IOObjectRelease(service) }
            if let value = IORegistryEntryCreateCFProperty(service, "AppleClamshellState" as CFString,
                                                          kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool {
                canReadLid = true
                closed = value
            }
        }
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let sources = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [Any] else { return }
        for source in sources {
            guard let values = IOPSGetPowerSourceDescription(info, source as CFTypeRef)?.takeUnretainedValue() as? [String: Any],
                  values[kIOPSTypeKey] as? String == kIOPSInternalBatteryType else { continue }
            onBattery = values[kIOPSPowerSourceStateKey] as? String == kIOPSBatteryPowerValue
            if let current = values[kIOPSCurrentCapacityKey] as? Double, let max = values[kIOPSMaxCapacityKey] as? Double, max > 0 {
                battery = Int((100 * current / max).rounded())
            }
            break
        }
    }

    var thermalName: String {
        switch thermal {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }
}

// Commands use a private inherited socket. The watchdog owns pmset and the
// transaction lock, so a parent crash cannot leave an in-flight pmset behind it.
private func lidReadPowerLine(_ fd: Int32) -> String? {
    var bytes: [UInt8] = []
    var byte: UInt8 = 0
    while read(fd, &byte, 1) == 1 {
        if byte == 10 { return String(decoding: bytes, as: UTF8.self) }
        bytes.append(byte)
    }
    return nil
}

@discardableResult
private func lidWritePowerLine(_ line: String, to fd: Int32) -> Bool {
    let bytes = Array((line + "\n").utf8)
    return bytes.withUnsafeBytes { buffer in
        var written = 0
        while written < buffer.count {
            let count = Darwin.write(fd, buffer.baseAddress!.advanced(by: written), buffer.count - written)
            if count <= 0 { return false }
            written += count
        }
        return true
    }
}

final class LidPowerWatchdog {
    private let channel: FileHandle
    private let process = Process()

    init() throws {
        var fds = [Int32](repeating: -1, count: 2)
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else {
            throw LidFailure("Could not open the lid watchdog channel.")
        }
        let parent = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
        let child = FileHandle(fileDescriptor: fds[1], closeOnDealloc: true)
        for fd in fds {
            _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
            var on: Int32 = 1
            _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        }
        var timeout = timeval(tv_sec: 10, tv_usec: 0)
        _ = setsockopt(parent.fileDescriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        channel = parent
        let nonce = UUID().uuidString
        process.executableURL = Bundle.main.executableURL
        process.arguments = ["--vecway-lid-watchdog", String(getpid()), nonce]
        process.standardInput = child
        process.standardOutput = child
        try process.run()
        try child.close()
        guard try response() == nonce else { throw LidFailure("Could not authenticate the lid watchdog channel.") }
    }

    var running: Bool { process.isRunning }

    func enableSleepPrevention(floor: Int, duration: Int?) throws {
        try send("sleep \(floor) \(duration ?? 0)")
    }
    func releaseSleepPrevention() throws { try send("release-sleep") }
    func setLowPower(_ enabled: Bool) throws { try send(enabled ? "low" : "normal") }
    func finish() throws { try send("finish") }

    private func send(_ action: String) throws {
        guard lidWritePowerLine(action, to: channel.fileDescriptor) else {
            throw LidFailure("The lid watchdog stopped responding; recovery will be retried.")
        }
        _ = try response()
    }

    private func response() throws -> String {
        guard let line = lidReadPowerLine(channel.fileDescriptor) else {
            try? channel.close()
            throw LidFailure("The lid watchdog stopped responding; recovery will be retried.")
        }
        if line.hasPrefix("!") { throw LidFailure(String(line.dropFirst())) }
        return line
    }
}

func lidRunPowerWatchdog(_ request: [String: Any]) -> Never {
    // A parent exiting between spawn and this check cannot have mutated power yet.
    guard let pid = request["pid"] as? Int, pid == Int(getppid()), pid > 1,
          let nonce = request["ready"] as? String, UUID(uuidString: nonce) != nil else { exit(2) }
    _ = setsid()
    do {
        let directory = try lidStateDirectory()
        let result: Void? = try lidWithPowerLock(in: directory) {
            var journal = try LidPowerJournal(in: directory)
            try journal.restore()
            var safety: (floor: Int, deadline: DispatchTime?)?
            if lidWritePowerLine(nonce, to: STDOUT_FILENO) {
                while true {
                    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
                    let ready = poll(&input, 1, safety == nil ? -1 : 2_000)
                    if ready < 0 && errno == EINTR { continue }
                    if let guardrail = safety {
                        let sample = LidPowerSample()
                        if guardrail.deadline.map({ DispatchTime.now() >= $0 }) == true
                            || LidRunPolicy.safetyReason(battery: sample.battery, onBattery: sample.onBattery,
                                                         floor: guardrail.floor, thermal: sample.thermal) != nil {
                            try journal.restore()
                            safety = nil
                        }
                    }
                    if ready == 0 { continue }
                    guard ready > 0, let command = lidReadPowerLine(STDIN_FILENO) else { break }
                    if command == "finish" {
                        try journal.restore()
                        lidWritePowerLine("ok", to: STDOUT_FILENO)
                        return
                    }
                    do {
                        switch command {
                        case "release-sleep":
                            try journal.restore(.sleep)
                            safety = nil
                        case "low":
                            if safety != nil { try journal.enable(.low) }
                        case "normal": try journal.restore(.low)
                        default:
                            let fields = command.split(separator: " ")
                            guard fields.count == 3, fields[0] == "sleep", safety == nil,
                                  let floor = Int(fields[1]), (1...100).contains(floor),
                                  let seconds = Int(fields[2]), (0...86_400).contains(seconds) else {
                                throw LidFailure("Invalid lid watchdog command.")
                            }
                            try journal.enable(.sleep)
                            safety = (floor, seconds == 0 ? nil : .now() + .seconds(seconds))
                        }
                        if !lidWritePowerLine("ok", to: STDOUT_FILENO) { break }
                    } catch {
                        if !lidWritePowerLine(lidWatchdogError(error), to: STDOUT_FILENO) { break }
                    }
                }
            }
            try lidRestoreAll(in: directory)
        }
        guard result != nil else { throw LidFailure("Another Vecway instance is using lid control or recovering it.") }
        exit(0)
    } catch {
        lidWritePowerLine(lidWatchdogError(error), to: STDOUT_FILENO)
        exit(1)
    }
}

private func lidWatchdogError(_ error: Error) -> String {
    "!" + error.localizedDescription.split(whereSeparator: \.isNewline).joined(separator: " ")
}
