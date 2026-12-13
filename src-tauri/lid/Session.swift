import Darwin
import Foundation

private let lidQueue = DispatchQueue(label: "ai.vecway.lid-session", qos: .utility)
private let lidSession = LidSession()

func lidRequest(_ request: [String: Any]) throws -> [String: Any] {
    try lidQueue.sync { try autoreleasepool { try lidSession.request(request) } }
}

private final class LidSession {
    private struct Run {
        var policy: LidRunPolicy
        let watchdog: LidPowerWatchdog
        var previousClosed: Bool?
    }

    private let apps = LidApps()
    private let network = LidNetwork()
    private lazy var bluetooth = LidBluetooth { request in
        do { return try lidRequest(request) }
        catch { return ["error": error.localizedDescription] }
    }
    private var config = try! LidConfig(LidConfig.defaults)
    private var directory: URL?
    private var bootstrapped = false
    private var timer: DispatchSourceTimer?
    private var run: Run?
    private var closed = false
    private var shuttingDown = false
    private var recoveryNote: String?
    private var needsRecovery: Bool { recoveryNote != nil }
    private var lastBle: Double = 0
    private var lastLan: Double = 0
    private var ticks = 0
    private var note = ""

    func request(_ request: [String: Any]) throws -> [String: Any] {
        guard !shuttingDown else { throw LidFailure("Vecway is shutting down.") }
        let ble = request["_ble"] as? Bool == true
        let lan = request["_lan"] as? Bool == true
        let action = request["action"] as? String ?? ""
        if (ble || lan) && !["status", "check", "stop", "rehearse", "hotspot", "restore"].contains(action) {
            throw LidFailure("This lid action requires the Mac’s desktop controls.")
        }
        if !bootstrapped { bootstrap() }
        if ble {
            guard config.enabled("bluetooth"), (request["_bleAuthorized"] as? () -> Bool)?() == true else {
                throw LidFailure("Bluetooth rescue is no longer authorized.")
            }
            lastBle = Self.epoch
        }
        if lan {
            lastLan = Self.epoch
            LidNetwork.recordLAN()
        }
        switch action {
        case "bootstrap": return [:]
        case "status": break
        case "check":
            if run == nil && needsRecovery { try recover() }
            try network.action("check")
        case "authorize":
            try requireIdle()
            try LidPowerAuthorization.update(true)
            if needsRecovery { try recover() }
            note = "Lid control is authorized."
        case "revoke":
            try requireIdle()
            if needsRecovery { try recover() }
            try LidPowerAuthorization.update(false)
            note = "Lid control authorization was removed."
        case "save": try save(request)
        case "start", "rehearse": try start(drill: action == "rehearse")
        case "stop":
            if run != nil { try finish("Normal sleep and session settings were restored.") }
            else if needsRecovery { try recover() }
        case "restore":
            if needsRecovery { try recover() }
            else { try network.action(action) }
        case "hotspot", "location": try network.action(action)
        case "shutdown":
            shuttingDown = true
            bluetooth.enable(false)
            if run != nil { try finish("Normal sleep and session settings were restored.") }
            else if needsRecovery { try recover() }
            else { try network.end() }
            return [:]
        default: throw LidFailure("Unknown lid control action.")
        }
        return snapshot(small: ble)
    }

    private func bootstrap() {
        bootstrapped = true
        do {
            let directory = try stateDirectory()
            let file = directory.appendingPathComponent("config.plist")
            if FileManager.default.fileExists(atPath: file.path) {
                config = try LidConfig(PropertyListSerialization.propertyList(from: Data(contentsOf: file), options: [], format: nil)
                    as? [String: Any] ?? [:], fillingDefaults: true)
            }
        } catch { note = "Could not load lid settings: \(error.localizedDescription)" }
        apps.configure(config.values)
        do { try network.configure(config.values, password: nil) }
        catch { note = error.localizedDescription }
        _ = try? recover()
        bluetooth.enable(config.enabled("bluetooth"))
    }

    private func stateDirectory() throws -> URL {
        if let directory { return directory }
        let directory = try lidStateDirectory()
        self.directory = directory
        return directory
    }

    private func recover() throws {
        do {
            guard try lidRecoverPending(in: stateDirectory()) else {
                throw LidFailure("Another Vecway instance is using lid control or recovering it.")
            }
        } catch {
            recoveryNote = error.localizedDescription
            throw error
        }
        if needsRecovery { note = "Normal sleep and session settings were restored." }
        recoveryNote = nil
    }

    private func requireIdle() throws {
        guard run == nil else { throw LidFailure("Stop the current lid session first.") }
    }

    private func save(_ request: [String: Any]) throws {
        try requireIdle()
        guard let values = request["config"] as? [String: Any] else { throw LidFailure("Missing lid settings.") }
        let candidate = try LidConfig(values)
        let file = try stateDirectory().appendingPathComponent("config.plist")
        let data = try PropertyListSerialization.data(fromPropertyList: candidate.values, format: .binary, options: 0)
        let password = request["password"] as? String
        try network.configure(candidate.values, password: password)
        do { try data.write(to: file, options: .atomic) }
        catch {
            try? network.configure(config.values, password: nil)
            throw error
        }
        config = candidate
        apps.configure(config.values)
        bluetooth.enable(config.enabled("bluetooth"))
        note = "Lid settings saved."
    }

    private func start(drill: Bool) throws {
        if let run {
            if run.policy.drill == drill { return }
            throw LidFailure("Stop the current lid session first.")
        }
        guard LidPowerAuthorization.installed else {
            throw LidFailure("First authorize lid control in Vecway on the Mac.")
        }
        if needsRecovery { try recover() }
        let sample = LidPowerSample()
        guard sample.canReadLid else { throw LidFailure("macOS did not report a built-in lid on this Mac.") }
        if let reason = safetyReason(sample) { throw LidFailure(reason) }
        var effective = config.values
        if drill {
            effective["failover"] = false
            effective["autoReturn"] = false
        }
        let watchdog = try LidPowerWatchdog()
        do {
            try watchdog.enableSleepPrevention(floor: config.batteryFloor,
                                               duration: LidRunPolicy.duration(config: config, drill: drill))
            try apps.begin(effective)
            try network.begin(effective)
        } catch {
            let startError = error
            do { try restoreSession(watchdog) }
            catch { throw LidFailure(startError.localizedDescription + "\n" + error.localizedDescription) }
            throw startError
        }
        let policy = LidRunPolicy(config: config, drill: drill, uptime: Self.uptime, epoch: Self.epoch)
        run = Run(policy: policy, watchdog: watchdog)
        ticks = 0
        note = drill ? "Closed-lid connection test started." : "Keep-awake session started."
        let source = DispatchSource.makeTimerSource(queue: lidQueue)
        source.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2), leeway: .milliseconds(100))
        source.setEventHandler { [weak self] in autoreleasepool { self?.heartbeat() } }
        timer = source
        source.resume()
        lidEmitSessionActive(true)
    }

    private func finish(_ reason: String, releaseSleepFirst: Bool = false) throws {
        guard let active = run else { return }
        run = nil
        lidEmitSessionActive(false)
        timer?.cancel()
        timer = nil
        try restoreSession(active.watchdog, releaseSleepFirst: releaseSleepFirst)
        note = reason
    }

    private func restoreSession(_ watchdog: LidPowerWatchdog, releaseSleepFirst: Bool = false) throws {
        var failures: [String] = []
        if releaseSleepFirst && watchdog.running { try? watchdog.releaseSleepPrevention() }
        do { try apps.end() } catch { failures.append(error.localizedDescription) }
        do { try network.end() } catch { failures.append(error.localizedDescription) }
        do { try watchdog.finish() } catch { failures.append(error.localizedDescription) }
        if !failures.isEmpty {
            let failure = "Restoration incomplete: " + failures.joined(separator: "\n")
            recoveryNote = failure
            throw LidFailure(failure)
        }
    }

    private func heartbeat() {
        guard var active = run else { return }
        let sample = readPower()
        ticks += 1
        let reason = safetyReason(sample)
            ?? (active.watchdog.running ? nil : "The lid watchdog stopped unexpectedly.")
            ?? active.policy.exitReason(at: Self.uptime, agentsBusy: active.policy.watchesAgents && lidAgentsBusy())
        if let reason {
            let message: String
            do { try finish(reason, releaseSleepFirst: true); message = reason }
            catch { message = reason + " " + error.localizedDescription }
            if config.enabled("notify") { lidNotify(message) }
            return
        }
        if active.previousClosed != closed && config.enabled("lowPower") {
            do { try active.watchdog.setLowPower(closed) }
            catch { note = error.localizedDescription }
        }
        active.previousClosed = closed
        run = active
        apps.tick(closed: closed)
        network.tick(closed: closed)
    }

    private func readPower() -> LidPowerSample {
        let sample = LidPowerSample()
        if sample.canReadLid { closed = sample.closed }
        return sample
    }

    private func safetyReason(_ sample: LidPowerSample) -> String? {
        LidRunPolicy.safetyReason(battery: sample.battery, onBattery: sample.onBattery,
                                  floor: config.batteryFloor, thermal: sample.thermal)
    }

    private func snapshot(small: Bool) -> [String: Any] {
        let sample = readPower()
        let networkStatus = network.status()
        var status: [String: Any] = [
            "active": run != nil, "closed": closed, "battery": sample.battery,
            "drill": run?.policy.drill ?? false, "ticks": ticks, "ssid": networkStatus["ssid"] ?? "",
            "note": recoveryNote ?? note, "until": run?.policy.until ?? 0, "authorized": LidPowerAuthorization.installed,
            "networkNote": networkStatus["networkNote"] ?? "", "online": networkStatus["online"] ?? NSNull(),
            "bluetoothReady": bluetooth.ready, "lastBle": lastBle, "lastLan": lastLan,
            "recoveryPending": needsRecovery,
        ]
        if !small {
            let appStatus = apps.status()
            if run != nil, let appNote = appStatus["appsNote"] as? String, !appNote.isEmpty { status["note"] = appNote }
            status["config"] = config.values
            status["thermal"] = sample.thermalName
            status["apps"] = appStatus["apps"] ?? []
            status["hotspotSaved"] = networkStatus["hotspotSaved"] ?? false
            status["location"] = networkStatus["location"] ?? false
        }
        return status
    }

    private static var epoch: Double { Date().timeIntervalSince1970 }
    private static var uptime: Double { Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000_000 }
}
