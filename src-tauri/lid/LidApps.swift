import AppKit
import CoreAudio
import Darwin
import Foundation

func lidReadUtilityJournal<T: Decodable>(_ name: String, as type: T.Type) throws -> T? {
    let url = try lidStateDirectory().appendingPathComponent(name)
    do { return try JSONDecoder().decode(type, from: Data(contentsOf: url)) }
    catch CocoaError.fileReadNoSuchFile { return nil }
}

func lidWriteUtilityJournal<T: Encodable>(_ state: T?, name: String) throws {
    let url = try lidStateDirectory().appendingPathComponent(name)
    if let state = state {
        try JSONEncoder().encode(state).write(to: url, options: .atomic)
    } else {
        do { try FileManager.default.removeItem(at: url) }
        catch CocoaError.fileNoSuchFile {}
    }
}

func lidRecoverUtilities() throws {
    var failures: [String] = []
    do { try LidApps.recover() } catch { failures.append(error.localizedDescription) }
    do { try LidNetwork.recover() } catch { failures.append(error.localizedDescription) }
    if !failures.isEmpty { throw LidUtilityError(failures.joined(separator: "; ")) }
}

final class LidApps {
    private struct Candidate {
        let app: NSRunningApplication
        let id: String
        let name: String
        let protection: String?
    }

    private struct Process {
        let identity: LidProcessIdentity
        let parent: pid_t
        let stopped: Bool
        let protected: Bool

        init?(_ pid: pid_t) {
            guard pid > 1 else { return nil }
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
            identity = LidProcessIdentity(pid: pid, uid: info.pbi_uid,
                                          startSeconds: info.pbi_start_tvsec, startMicroseconds: info.pbi_start_tvusec)
            parent = pid_t(info.pbi_ppid)
            stopped = info.pbi_status == UInt32(SSTOP)
            protected = info.pbi_flags & UInt32(PROC_FLAG_SYSTEM | PROC_FLAG_TRACED | PROC_FLAG_INEXIT) != 0
        }

        static func path(_ pid: pid_t) -> String? {
            var buffer = [CChar](repeating: 0, count: 4 * Int(PATH_MAX))
            let length = buffer.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32($0.count)) }
            return length > 0 ? String(cString: buffer) : nil
        }
    }

    private struct MutedOutput: Codable {
        let uid: String
        var channels: [UInt32]
    }

    private struct Journal: Codable {
        var paused: [LidProcessIdentity] = []
        var muted: MutedOutput?
        var isEmpty: Bool { paused.isEmpty && muted == nil }
    }

    private static let journalName = "apps-recovery.json"
    private var config: [String: Any]?
    private var policy = LidAppPolicy([:])
    private var candidates: [Candidate] = []
    private var scannedAt: TimeInterval = -.infinity
    private var closed = false
    private var note = ""
    private var journal = Journal()

    func configure(_ config: [String: Any]) {
        policy = LidAppPolicy(config)
        scannedAt = -.infinity
    }

    func status() -> [String: Any] {
        refresh()
        let apps: [[String: Any]] = candidates.map { entry in
            ["id": entry.id, "name": entry.name, "protected": entry.protection != nil, "reason": entry.protection ?? ""]
        }
        return ["apps": apps, "appsNote": note]
    }

    func begin(_ config: [String: Any]) throws {
        try Self.recover()
        journal = Journal()
        self.config = config
        configure(config)
        closed = false
        note = ""
    }

    func tick(closed: Bool) {
        guard let config = config else { return }
        let justClosed = closed && !self.closed
        self.closed = closed
        if !closed {
            if !journal.isEmpty {
                do { try Self.restore(&journal); note = "" }
                catch { note = error.localizedDescription }
            }
            return
        }
        if justClosed {
            note = ""
            if config["lock"] as? Bool == true && !Self.lockScreen() {
                note = "macOS could not lock the screen."
            }
            if config["mute"] as? Bool == true {
                do { try mute() } catch { note = error.localizedDescription }
            }
            scannedAt = -.infinity
        }
        guard (config["aggressive"] as? Bool == true) || !(config["pause"] as? [String] ?? []).isEmpty else { return }
        // Re-evaluate the ancestry before each batch, including apps launched with the lid closed.
        guard refresh() else { return }
        do { try pauseCandidates() } catch { note = error.localizedDescription }
    }

    func end() throws {
        config = nil
        closed = false
        do { try Self.restore(&journal); note = "" }
        catch { note = error.localizedDescription; throw error }
    }

    static func recover() throws {
        guard var journal = try lidReadUtilityJournal(journalName, as: Journal.self) else { return }
        try restore(&journal)
    }

    private static func persist(_ journal: Journal) throws {
        try lidWriteUtilityJournal(journal.isEmpty ? nil : journal, name: journalName)
    }

    @discardableResult
    private func refresh() -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - scannedAt >= 5 else { return false }
        scannedAt = now
        let running = NSWorkspace.shared.runningApplications
        let bundled: [pid_t: URL] = Dictionary(uniqueKeysWithValues: running.compactMap { app in
            guard let url = app.bundleURL else { return nil }
            return (app.processIdentifier, url.resolvingSymlinksInPath())
        })
        let serviceOwners = Self.serviceOwners(bundles: bundled)
        candidates = running.compactMap { app -> Candidate? in
            guard let id = app.bundleIdentifier, let name = app.localizedName,
                  let url = bundled[app.processIdentifier] else { return nil }
            let pid = app.processIdentifier
            let system = url.path.hasPrefix("/System/") || id == "com.apple.finder"
            let protection = policy.protection(id: id, name: name, regular: app.activationPolicy == .regular,
                                               system: system, servesAgent: serviceOwners.contains(pid) || pid == getpid())
            return Candidate(app: app, id: id, name: name, protection: protection)
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        return true
    }

    private static func serviceOwners(bundles: [pid_t: URL]) -> Set<pid_t> {
        let bytes = proc_listpids(UInt32(PROC_ALL_PIDS), 0, nil, 0)
        guard bytes > 0 else { return Set(bundles.keys) }
        let stride = MemoryLayout<pid_t>.stride
        var pids = [pid_t](repeating: 0, count: Int(bytes) / stride + 64)
        let count = pids.withUnsafeMutableBytes { proc_listpids(UInt32(PROC_ALL_PIDS), 0, $0.baseAddress, Int32($0.count)) }
        // Do not pause anything when enumeration is incomplete.
        guard count > 0, Int(count) < pids.count * stride else { return Set(bundles.keys) }
        var parents: [pid_t: pid_t] = [:]
        for pid in pids.prefix(Int(count) / stride) {
            if let process = Process(pid) { parents[pid] = process.parent }
        }
        var protected: Set<pid_t> = []
        for (pid, parent) in parents where parent > 1 {
            var owner = parent
            while owner > 1 {
                if let bundle = bundles[owner] {
                    // A non-bundled child may be a CLI, agent, proxy, or user service.
                    if let executable = Process.path(pid), executable.hasPrefix(bundle.path + "/"),
                       !LidAppPolicy.isServiceName(URL(fileURLWithPath: executable).lastPathComponent) {
                        owner = parents[owner] ?? 0
                        continue
                    }
                    protected.insert(owner)
                }
                owner = parents[owner] ?? 0
            }
        }
        return protected
    }

    private func pauseCandidates() throws {
        for candidate in candidates where policy.pauses(id: candidate.id, protection: candidate.protection) {
            let pid = candidate.app.processIdentifier
            guard !candidate.app.isTerminated, let process = Process(pid), process.identity.uid == geteuid(),
                  !process.stopped, !process.protected, !journal.paused.contains(process.identity) else { continue }
            journal.paused.append(process.identity)
            do { try Self.persist(journal) }
            catch { journal.paused.removeLast(); throw error }
            // Check again after the journal write; never signal a known reused PID.
            guard let current = Process(pid), current.identity == process.identity,
                  !current.stopped, !current.protected, kill(pid, SIGSTOP) == 0 else {
                journal.paused.removeLast()
                try Self.persist(journal)
                continue
            }
        }
    }

    private func mute() throws {
        guard journal.muted == nil else { return }
        guard let device = LidAudio.defaultOutput(), let uid = LidAudio.uid(device),
              let channels = LidAudio.unmutedChannels(device) else {
            throw LidUtilityError("The current audio output does not support mute.")
        }
        guard !channels.isEmpty else { return }
        journal.muted = MutedOutput(uid: uid, channels: channels)
        do { try Self.persist(journal) }
        catch { journal.muted = nil; throw error }
        if !channels.allSatisfy({ LidAudio.setMuted(true, device, $0) }) {
            try Self.restore(&journal)
            throw LidUtilityError("macOS could not mute the current audio output.")
        }
    }

    private static func restore(_ journal: inout Journal) throws {
        guard !journal.isEmpty else { return }
        journal.paused.removeAll { saved in
            guard let current = Process(saved.pid) else { return kill(saved.pid, 0) != 0 && errno == ESRCH }
            guard saved.mayResume(current: current.identity, stopped: current.stopped) else { return true }
            return kill(saved.pid, SIGCONT) == 0 || errno == ESRCH
        }
        if var output = journal.muted, let device = LidAudio.device(output.uid) {
            output.channels.removeAll { LidAudio.muted(device, $0) == false || LidAudio.setMuted(false, device, $0) }
            journal.muted = output.channels.isEmpty ? nil : output
        }
        try persist(journal)
        if !journal.isEmpty {
            let pending = [journal.paused.isEmpty ? nil : "paused applications", journal.muted == nil ? nil : "the original audio output"]
                .compactMap { $0 }.joined(separator: " and ")
            throw LidUtilityError("Could not restore \(pending); rollback is still pending.")
        }
    }

    private typealias ScreenLock = @convention(c) () -> Void

    private static let requestScreenLock: ScreenLock? = {
        guard let library = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY | RTLD_LOCAL) else { return nil }
        guard let symbol = dlsym(library, "SACLockScreenImmediate") else { dlclose(library); return nil }
        return unsafeBitCast(symbol, to: ScreenLock.self)
    }()

    private static func lockScreen() -> Bool {
        guard let lock = requestScreenLock else { return false }
        lock()
        return true
    }
}

private enum LidAudio {
    private static let system = AudioObjectID(kAudioObjectSystemObject)

    private static func address(_ selector: AudioObjectPropertySelector, output: Bool = false,
                                channel: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: output ? kAudioObjectPropertyScopeOutput : kAudioObjectPropertyScopeGlobal,
                                   mElement: channel)
    }

    static func defaultOutput() -> AudioObjectID? {
        var prop = address(kAudioHardwarePropertyDefaultOutputDevice)
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &prop, 0, nil, &size, &device) == noErr, device != kAudioObjectUnknown else { return nil }
        return device
    }

    static func uid(_ device: AudioObjectID) -> String? {
        var prop = address(kAudioDevicePropertyDeviceUID)
        var result: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout.size(ofValue: result))
        guard AudioObjectGetPropertyData(device, &prop, 0, nil, &size, &result) == noErr else { return nil }
        return result?.takeRetainedValue() as String?
    }

    static func device(_ uid: String) -> AudioObjectID? {
        var prop = address(kAudioHardwarePropertyTranslateUIDToDevice)
        var device = AudioObjectID(kAudioObjectUnknown)
        let uid = uid as CFString
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let result = withUnsafePointer(to: uid) { ptr in
            AudioObjectGetPropertyData(system, &prop, UInt32(MemoryLayout<CFString>.size), ptr, &size, &device)
        }
        return result == noErr && device != kAudioObjectUnknown ? device : nil
    }

    static func unmutedChannels(_ device: AudioObjectID) -> [UInt32]? {
        let main = kAudioObjectPropertyElementMain
        if let muted = muted(device, main) { return muted ? [] : [main] }
        var prop = address(kAudioDevicePropertyPreferredChannelsForStereo, output: true)
        var channels = [UInt32](repeating: 0, count: 2)
        var size = UInt32(2 * MemoryLayout<UInt32>.size)
        let status = channels.withUnsafeMutableBytes { AudioObjectGetPropertyData(device, &prop, 0, nil, &size, $0.baseAddress!) }
        guard status == noErr else { return nil }
        var unmuted: [UInt32] = []
        for channel in channels {
            guard let muted = muted(device, channel) else { return nil }
            if !muted { unmuted.append(channel) }
        }
        return unmuted
    }

    static func muted(_ device: AudioObjectID, _ channel: UInt32) -> Bool? {
        var prop = address(kAudioDevicePropertyMute, output: true, channel: channel)
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(device, &prop, 0, nil, &size, &value) == noErr else { return nil }
        return value != 0
    }

    static func setMuted(_ muted: Bool, _ device: AudioObjectID, _ channel: UInt32) -> Bool {
        var prop = address(kAudioDevicePropertyMute, output: true, channel: channel)
        var value: UInt32 = muted ? 1 : 0
        return AudioObjectSetPropertyData(device, &prop, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value) == noErr
    }
}
