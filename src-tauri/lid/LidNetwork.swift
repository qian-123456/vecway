import AppKit
import CoreLocation
import CoreWLAN
import Darwin
import Foundation
import Security
import UserNotifications

final class LidNetwork {
    private struct Settings {
        var hotspot = ""
        var failover = false
        var preferred: [String] = []
        var autoReturn = false
        var notify = false

        init(_ config: [String: Any] = [:]) {
            hotspot = config["hotspot"] as? String ?? ""
            failover = config["failover"] as? Bool ?? false
            preferred = (config["preferred"] as? [String] ?? []).filter { !$0.isEmpty && $0 != hotspot }
            autoReturn = config["autoReturn"] as? Bool ?? false
            notify = config["notify"] as? Bool ?? false
        }
    }

    private struct State {
        var ssid = ""
        var online: Bool?
        var saved = false
        var checkedHotspot: String?
        var location = false
        var note = ""
        var scheduled = false
        var actionPending = false
    }

    private struct Journal: Codable {
        let original: String?
        let originalSecured: Bool
    }

    private static let journalName = "network-recovery.json"
    private static let lan = NSLock()
    private static var lastLAN: TimeInterval = 0
    private static var lanUptime: TimeInterval = -.infinity
    private let worker = DispatchQueue(label: "dev.vecway.lid.network", qos: .utility)
    private let lock = NSLock()
    private var state = State()
    private var nextPoll: TimeInterval = 0
    private var settings = Settings()
    private var ownsPowerLock = false
    private var active = false
    private var closed = false

    // Only the network worker accesses the Wi-Fi device and switch policy.
    private var policy = LidNetworkPolicy()
    private var origin: (ssid: String, secured: Bool)?
    private var lastProbe: TimeInterval = -.infinity
    private var lastProbeSSID: String?
    private var lastProbeResult = false
    private var lastPreferredScan: TimeInterval = -.infinity
    private var locationManager: CLLocationManager?

    static func recordLAN() {
        lan.lock()
        lastLAN = Date().timeIntervalSince1970
        lanUptime = ProcessInfo.processInfo.systemUptime
        lan.unlock()
    }

    private static func lanStatus() -> (time: TimeInterval, recent: Bool) {
        lan.lock()
        defer { lan.unlock() }
        return (lastLAN, ProcessInfo.processInfo.systemUptime - lanUptime < 30)
    }

    private func locked<T>(_ access: (inout State) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return access(&state)
    }

    func status() -> [String: Any] {
        if locked({ !ownsPowerLock && !$0.actionPending }) {
            worker.sync { _ = refresh(Self.interface(), settings: settingsSnapshot()) }
        }
        let snapshot = locked { $0 }
        return ["ssid": snapshot.ssid, "online": (snapshot.online as Any?) ?? NSNull(),
                "hotspotSaved": snapshot.saved, "location": snapshot.location,
                "networkNote": snapshot.note, "lastLan": Self.lanStatus().time]
    }

    func configure(_ config: [String: Any], password: String?) throws {
        let settings = Settings(config)
        if let password = password, !password.isEmpty {
            guard !settings.hotspot.isEmpty else { throw LidUtilityError("Set the iPhone hotspot name before saving its password.") }
            try Keychain.save(password, for: settings.hotspot)
        }
        locked {
            if self.settings.hotspot != settings.hotspot { $0.saved = false; $0.checkedHotspot = nil }
            self.settings = settings
            if let password = password, !password.isEmpty {
                $0.saved = true
                $0.checkedHotspot = settings.hotspot
            }
            nextPoll = 0
        }
    }

    func begin(_ config: [String: Any]) throws {
        try configure(config, password: nil)
        locked { _ in ownsPowerLock = true }
        worker.async { [self] in
            policy = LidNetworkPolicy()
            origin = nil
            if let interface = Self.interface(), let ssid = interface.ssid(), ssid != settingsSnapshot().hotspot {
                origin = (ssid, interface.security() != .none)
            }
            lastPreferredScan = -.infinity
            locked { _ in active = ownsPowerLock; nextPoll = 0 }
            schedule()
        }
    }

    func tick(closed: Bool) {
        locked { _ in self.closed = closed }
        schedule()
    }

    func end() throws {
        let hadPowerLock = locked { _ in
            let owned = ownsPowerLock
            ownsPowerLock = false
            active = false
            closed = false
            return owned
        }
        try worker.sync {
            defer { origin = nil; locked { _ in nextPoll = 0 } }
            let settings = settingsSnapshot()
            do {
                try Self.withAccess(alreadyOwned: hadPowerLock, requireAccess: false) {
                    guard let journal = try lidReadUtilityJournal(Self.journalName, as: Journal.self) else { return }
                    let interface = try Self.requireInterface()
                    try Self.restore(journal, interface: interface)
                    update(interface, online: nil, note: "Restored the Wi-Fi that was in use before switching.")
                    if settings.notify { Self.notify(interface.ssid()) }
                }
            } catch {
                locked { $0.note = error.localizedDescription }
                throw error
            }
        }
    }

    func action(_ name: String) throws {
        if name == "location" {
            DispatchQueue.main.async { [self] in
                let manager = locationManager ?? CLLocationManager()
                locationManager = manager
                switch manager.authorizationStatus {
                case .notDetermined: manager.requestWhenInUseAuthorization()
                case .denied, .restricted:
                    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices") {
                        NSWorkspace.shared.open(url)
                    }
                default: break
                }
            }
            return
        }
        let settings = settingsSnapshot()
        switch name {
        case "check", "restore": break
        case "hotspot":
            guard !settings.hotspot.isEmpty else { throw LidUtilityError("Set your iPhone hotspot name first.") }
        default: throw LidUtilityError("Unknown network action.")
        }
        let accepted = locked { state in
            guard !state.actionPending else { return false }
            state.actionPending = true
            state.online = nil
            state.note = name == "check" ? "Checking internet access…" : "Switching Wi-Fi…"
            return true
        }
        guard accepted else { throw LidUtilityError("A Wi-Fi action is already running.") }
        let hadPowerLock = locked { _ in ownsPowerLock }
        worker.async { [self] in
            let interface = Self.interface()
            do {
                switch name {
                case "check":
                    let online = probe(interface)
                    update(interface, online: online,
                           note: online ? "Internet check passed." : "No internet; local or Bluetooth rescue may still be available.")
                default:
                    try Self.withAccess(alreadyOwned: hadPowerLock) {
                        let interface = try Self.requireInterface()
                        if name == "hotspot" { try hotspot(interface, settings: settings) }
                        else { try manualRestore(interface, settings: settings) }
                    }
                }
            } catch {
                update(interface, online: nil, note: error.localizedDescription)
            }
            locked { $0.actionPending = false }
        }
    }

    private static func withAccess(alreadyOwned: Bool, requireAccess: Bool = true, _ body: () throws -> Void) throws {
        if alreadyOwned { try body(); return }
        let result: Void? = try lidWithPowerLock(in: lidStateDirectory(), body)
        if result == nil && requireAccess { throw LidUtilityError("Another Vecway instance is using lid control.") }
    }

    static func recover() throws {
        guard let journal = try lidReadUtilityJournal(journalName, as: Journal.self) else { return }
        try restore(journal, interface: requireInterface())
    }

    private func settingsSnapshot() -> Settings { locked { _ in settings } }

    private func schedule() {
        let shouldPoll = locked { state in
            let now = ProcessInfo.processInfo.systemUptime
            guard active, !state.scheduled, !state.actionPending, now >= nextPoll else { return false }
            state.scheduled = true
            nextPoll = now + 5
            return true
        }
        guard shouldPoll else { return }
        worker.async { [self] in
            defer { locked { $0.scheduled = false } }
            guard locked({ _ in active }) else { return }
            poll()
        }
    }

    private func refresh(_ interface: CWInterface?, settings: Settings) -> (ssid: String?, location: Bool) {
        let ssid = interface?.ssid()
        let location = Self.locationAllowed()
        let needsKeychainLookup = locked { $0.checkedHotspot != settings.hotspot }
        let saved: Bool? = needsKeychainLookup ? (settings.hotspot.isEmpty ? false : (try? Keychain.contains(settings.hotspot))) : nil
        locked {
            if $0.ssid != (ssid ?? "") { $0.online = nil }
            $0.ssid = ssid ?? ""
            if self.settings.hotspot == settings.hotspot, $0.checkedHotspot != settings.hotspot, let saved = saved {
                $0.saved = saved
                $0.checkedHotspot = settings.hotspot
            }
            $0.location = location
        }
        return (ssid, location)
    }

    private func poll() {
        let settings = settingsSnapshot()
        let interface = Self.interface()
        let (ssid, location) = refresh(interface, settings: settings)
        let now = ProcessInfo.processInfo.systemUptime
        guard locked({ !$0.actionPending && active && closed }) else {
            _ = policy.stablePreferred(nil, now: now)
            return
        }
        if origin == nil, let interface = interface, let ssid = ssid, ssid != settings.hotspot {
            origin = (ssid, interface.security() != .none)
        }
        let due = ssid != lastProbeSSID || now - lastProbe >= 20
        let online = due ? probe(interface) : lastProbeResult
        if due { update(interface, online: online) }
        let sampled = ProcessInfo.processInfo.systemUptime
        let lanRecent = Self.lanStatus().recent
        let onLAN = !online && !lanRecent && (interface.map(Self.hasLocalAddress) ?? false)
        let failover = policy.shouldFailOver(now: sampled, linked: onLAN, lanRecent: lanRecent, internet: online)
        guard let interface = interface, location, locked({ !$0.actionPending && active && closed }) else { return }
        if settings.failover && failover && locked({ $0.saved }) && ssid != settings.hotspot {
            do { try hotspot(interface, settings: settings) }
            catch {
                policy.failed(now: ProcessInfo.processInfo.systemUptime)
                update(interface, online: nil, note: error.localizedDescription)
            }
            return
        }
        guard settings.autoReturn, !settings.preferred.isEmpty, ssid == settings.hotspot else {
            _ = policy.stablePreferred(nil, now: sampled)
            return
        }
        guard sampled >= policy.retryAt, sampled - lastPreferredScan >= 10 else { return }
        lastPreferredScan = sampled
        do {
            let results = try interface.scanForNetworks(withName: nil)
            let candidate = settings.preferred.first { name in
                results.contains { $0.ssid == name && $0.rssiValue >= -72 }
            }
            guard let preferred = policy.stablePreferred(candidate, now: sampled),
                  locked({ !$0.actionPending && active && closed }) else { return }
            try switchToPreferred(preferred, interface: interface, settings: settings)
        } catch {
            policy.failed(now: ProcessInfo.processInfo.systemUptime)
            update(interface, online: nil, note: error.localizedDescription)
        }
    }

    private func hotspot(_ interface: CWInterface, settings: Settings) throws {
        if interface.ssid() == settings.hotspot {
            let online = probe(interface)
            update(interface, online: online, note: "Already connected to the iPhone hotspot.")
            return
        }
        guard let password = try Keychain.password(settings.hotspot) else {
            throw LidUtilityError("No password is saved in Keychain for the iPhone hotspot.")
        }
        let journal = try capture(interface)
        do {
            try Self.join(settings.hotspot, interface: interface, password: password)
        } catch {
            let cause = error.localizedDescription
            do { try Self.restore(journal, interface: interface) }
            catch { throw LidUtilityError("\(cause) Rollback is pending: \(error.localizedDescription)") }
            throw LidUtilityError(cause)
        }
        policy.switched(now: ProcessInfo.processInfo.systemUptime)
        let online = probeAfterSwitch(interface)
        update(interface, online: online, note: online ? "Connected to the iPhone hotspot." : "Connected to the iPhone hotspot, but the internet check failed.")
        if settings.notify { Self.notify(interface.ssid()) }
    }

    private func manualRestore(_ interface: CWInterface, settings: Settings) throws {
        var failure: Error?
        let existing = try lidReadUtilityJournal(Self.journalName, as: Journal.self)
        let sessionActive = locked { _ in active }
        for ssid in settings.preferred {
            if interface.ssid() == ssid {
                if !sessionActive || existing?.original == ssid {
                    try lidWriteUtilityJournal(nil as Journal?, name: Self.journalName)
                }
                update(interface, online: probe(interface), note: "Already connected to preferred Wi-Fi.")
                return
            }
            do {
                try switchToPreferred(ssid, interface: interface, settings: settings)
                if !sessionActive || existing?.original == ssid {
                    try lidWriteUtilityJournal(nil as Journal?, name: Self.journalName)
                }
                return
            } catch { failure = error }
        }
        guard let journal = existing else {
            throw failure ?? LidUtilityError("No original or preferred Wi-Fi is available to restore.")
        }
        try Self.restore(journal, interface: interface)
        policy.switched(now: ProcessInfo.processInfo.systemUptime)
        update(interface, online: probeAfterSwitch(interface), note: "Restored the original Wi-Fi.")
        if settings.notify { Self.notify(interface.ssid()) }
    }

    private func switchToPreferred(_ ssid: String, interface: CWInterface, settings: Settings) throws {
        let previous = interface.ssid()
        let previousSecured = interface.security() != .none
        let journal = try capture(interface)
        do {
            try Self.join(ssid, interface: interface)
            guard probeAfterSwitch(interface) else {
                throw LidUtilityError("Preferred Wi-Fi \(ssid) did not provide internet access.")
            }
        } catch {
            let cause = error.localizedDescription
            if let previous = previous, interface.ssid() != previous {
                do {
                    let password = previous == settings.hotspot ? try Keychain.password(previous) : nil
                    try Self.join(previous, interface: interface, password: password, requireSecured: previousSecured)
                } catch {
                    throw LidUtilityError("\(cause) Could not reconnect to \(previous): \(error.localizedDescription)")
                }
            } else if previous == nil {
                try Self.restore(journal, interface: interface)
            }
            if journal.original == previous {
                try lidWriteUtilityJournal(nil as Journal?, name: Self.journalName)
            }
            throw LidUtilityError(cause)
        }
        if journal.original == ssid { try lidWriteUtilityJournal(nil as Journal?, name: Self.journalName) }
        policy.switched(now: ProcessInfo.processInfo.systemUptime)
        update(interface, online: true, note: "Connected to preferred Wi-Fi.")
        if settings.notify { Self.notify(ssid) }
    }

    private func capture(_ interface: CWInterface) throws -> Journal {
        if let existing = try lidReadUtilityJournal(Self.journalName, as: Journal.self) { return existing }
        let current = interface.ssid()
        guard current != nil || !Self.linked(interface) else {
            throw LidUtilityError("Allow Location Services so Vecway can identify and restore your current Wi-Fi.")
        }
        let journal = Journal(original: origin?.ssid ?? current, originalSecured: origin?.secured ?? (interface.security() != .none))
        try lidWriteUtilityJournal(journal, name: Self.journalName)
        return journal
    }

    private static func restore(_ journal: Journal, interface: CWInterface) throws {
        if let ssid = journal.original {
            try join(ssid, interface: interface, requireSecured: journal.originalSecured)
        } else if linked(interface) {
            interface.disassociate()
            guard !linked(interface) else { throw LidUtilityError("macOS did not disconnect from the temporary Wi-Fi.") }
        }
        try lidWriteUtilityJournal(nil as Journal?, name: journalName)
    }

    private static func interface() -> CWInterface? { CWWiFiClient.shared().interface() }

    private static func requireInterface() throws -> CWInterface {
        guard let interface = interface(), interface.powerOn() else { throw LidUtilityError("Wi-Fi is unavailable or turned off.") }
        return interface
    }

    private static func linked(_ interface: CWInterface) -> Bool {
        interface.ssid() != nil || interface.bssid() != nil || (interface.rssiValue() < 0 && interface.wlanChannel() != nil)
    }

    private static func hasLocalAddress(_ interface: CWInterface) -> Bool {
        guard linked(interface), let name = interface.interfaceName else { return false }
        var addresses: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addresses) == 0, let first = addresses else { return false }
        defer { freeifaddrs(first) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let entry = cursor?.pointee {
            cursor = entry.ifa_next
            guard String(cString: entry.ifa_name) == name, let address = entry.ifa_addr else { continue }
            switch Int32(address.pointee.sa_family) {
            case AF_INET:
                let ip = UnsafeRawPointer(address).assumingMemoryBound(to: sockaddr_in.self).pointee.sin_addr.s_addr
                if ip != 0 { return true }
            case AF_INET6:
                return true
            default: continue
            }
        }
        return false
    }

    private static func locationAllowed() -> Bool {
        let status = CLLocationManager.authorizationStatus()
        return CLLocationManager.locationServicesEnabled() && status == .authorizedAlways
    }

    private static func join(_ ssid: String, interface: CWInterface, password: String? = nil, requireSecured: Bool = false) throws {
        if interface.ssid() == ssid { return }
        let networks = try interface.scanForNetworks(withName: ssid).filter { $0.ssid == ssid }
        guard !networks.isEmpty else {
            if !locationAllowed() { throw LidUtilityError("Allow Location Services to find and join Wi-Fi.") }
            throw LidUtilityError("Wi-Fi \(ssid) is not available.")
        }
        // Never downgrade a secured network to an open impostor with the same name.
        let secured = requireSecured || password != nil || networks.contains { !$0.supportsSecurity(.none) }
        let credential = password ?? (secured ? Keychain.wifiPassword(ssid) : nil)
        guard !secured || credential != nil else { throw LidUtilityError("macOS did not provide a saved password for \(ssid).") }
        guard let network = networks.filter({ $0.supportsSecurity(.none) != secured }).max(by: { $0.rssiValue < $1.rssiValue }) else {
            throw LidUtilityError("No matching secured Wi-Fi was found for \(ssid).")
        }
        do { try interface.associate(to: network, password: credential) }
        catch { throw LidUtilityError("Could not join Wi-Fi \(ssid): \(error.localizedDescription)") }
        guard interface.ssid() == ssid else { throw LidUtilityError("macOS did not confirm a connection to \(ssid).") }
    }

    private func update(_ interface: CWInterface?, online: Bool?, note: String? = nil) {
        let ssid = interface?.ssid() ?? ""
        locked {
            $0.ssid = ssid
            $0.online = online
            if let note = note { $0.note = note }
        }
    }

    private func probe(_ interface: CWInterface?) -> Bool {
        let result = LidInternetProbe.run()
        lastProbeSSID = interface?.ssid()
        lastProbeResult = result
        lastProbe = ProcessInfo.processInfo.systemUptime
        return result
    }

    private func probeAfterSwitch(_ interface: CWInterface) -> Bool {
        update(interface, online: nil)
        // An association can finish before DHCP and routing do.
        if probe(interface) { return true }
        Thread.sleep(forTimeInterval: 2)
        return probe(interface)
    }

    private static func notify(_ ssid: String?) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert]) { allowed, _ in
            guard allowed else { return }
            let content = UNMutableNotificationContent()
            content.title = "Vecway Wi-Fi"
            content.body = ssid.map { "Connected to \($0)." } ?? "Disconnected from temporary Wi-Fi."
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
        }
    }
}

private enum Keychain {
    private static func query(_ ssid: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "dev.vecway.lid.hotspot", kSecAttrAccount as String: ssid,
         kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail]
    }

    static func save(_ password: String, for ssid: String) throws {
        let query = query(ssid)
        let value = Data(password.utf8)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: value] as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw error(status) }
        var item = query
        item.removeValue(forKey: kSecUseAuthenticationUI as String)
        item[kSecValueData as String] = value
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else { throw error(added) }
    }

    static func contains(_ ssid: String) throws -> Bool {
        let status = SecItemCopyMatching(query(ssid) as CFDictionary, nil)
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw error(status) }
        return true
    }

    static func password(_ ssid: String) throws -> String? {
        var query = query(ssid)
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw error(status) }
        return (item as? Data).flatMap { String(data: $0, encoding: .utf8) }
    }

    static func wifiPassword(_ ssid: String) -> String? {
        var password: NSString?
        for domain: CWKeychainDomain in [.user, .system] {
            if CWKeychainFindWiFiPassword(domain, Data(ssid.utf8), &password) == errSecSuccess {
                return password as String?
            }
        }
        return nil
    }

    private static func error(_ status: OSStatus) -> LidUtilityError {
        let message = SecCopyErrorMessageString(status, nil) as String? ?? "error \(status)"
        return LidUtilityError("Could not access the hotspot password in Keychain: \(message)")
    }
}

private final class LidInternetProbe: @unchecked Sendable {
    private let signal = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var success = false

    static func run() -> Bool {
        let state = LidInternetProbe()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 4
        let session = URLSession(configuration: config)
        let url = URL(string: "https://www.apple.com/library/test/success.html")!
        let task = session.dataTask(with: url) { data, response, _ in
            let body = data.flatMap { String(data: $0, encoding: .utf8) }
            let http = response as? HTTPURLResponse
            state.lock.lock()
            state.success = http?.statusCode == 200 && http?.url == url && body?.contains("<BODY>Success</BODY>") == true
            state.lock.unlock()
            state.signal.signal()
        }
        task.resume()
        let finished = state.signal.wait(timeout: .now() + 4) == .success
        session.invalidateAndCancel()
        guard finished else { return false }
        state.lock.lock()
        defer { state.lock.unlock() }
        return state.success
    }
}
