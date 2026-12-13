import Foundation
import CoreFoundation

struct LidFailure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct LidConfig {
    static let defaults: [String: Any] = [
        "mode": "timed", "minutes": 60, "batteryFloor": 20,
        "lock": true, "mute": false, "lowPower": false,
        "pause": [String](), "keep": [String](), "aggressive": false,
        "hotspot": "", "failover": false, "preferred": [String](),
        "autoReturn": true, "notify": true, "bluetooth": false,
    ]

    let values: [String: Any]
    var mode: String { values["mode"] as! String }
    var minutes: Int { values["minutes"] as! Int }
    var batteryFloor: Int { values["batteryFloor"] as! Int }
    func enabled(_ key: String) -> Bool { values[key] as! Bool }

    init(_ values: [String: Any], fillingDefaults: Bool = false) throws {
        var config: [String: Any] = [:]
        for (key, fallback) in Self.defaults {
            guard let value = values[key] ?? (fillingDefaults ? fallback : nil) else {
                throw LidFailure("Missing lid setting: \(key).")
            }
            switch key {
            case "mode":
                guard let mode = value as? String, ["timed", "smart", "manual"].contains(mode) else {
                    throw LidFailure("Choose a valid lid session mode.")
                }
                config[key] = mode
            case "minutes", "batteryFloor":
                let range = key == "minutes" ? 1...1440 : 1...100
                guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                      let integer = Int(exactly: number.doubleValue), range.contains(integer) else {
                    throw LidFailure("\(key) must be an integer from \(range.lowerBound) to \(range.upperBound).")
                }
                config[key] = integer
            case "pause", "keep", "preferred":
                guard let names = value as? [String], names.allSatisfy({ name in
                    !name.isEmpty && (key == "preferred"
                        ? name.utf8.count <= 32 && !name.utf8.contains(0)
                        : name.utf8.count <= 255 && name.utf8.allSatisfy(Self.bundleCharacter))
                }) else { throw LidFailure("Invalid list: \(key).") }
                var seen = Set<String>()
                config[key] = names.filter { seen.insert($0).inserted }
            case "hotspot":
                guard let ssid = value as? String, ssid.utf8.count <= 32, !ssid.utf8.contains(0) else {
                    throw LidFailure("A hotspot name can contain up to 32 UTF-8 bytes.")
                }
                config[key] = ssid
            default:
                guard let boolean = value as? NSNumber, CFGetTypeID(boolean) == CFBooleanGetTypeID() else {
                    throw LidFailure("\(key) must be true or false.")
                }
                config[key] = boolean.boolValue
            }
        }
        self.values = config
    }

    private static func bundleCharacter(_ byte: UInt8) -> Bool {
        (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
            || byte == 45 || byte == 46 || byte == 95
    }
}

struct LidRunPolicy {
    static let drillSeconds = 300
    static let smartIdleSeconds: Double = 10

    static func duration(config: LidConfig, drill: Bool) -> Int? {
        if drill { return drillSeconds }
        return config.mode == "timed" ? config.minutes * 60 : nil
    }

    let drill: Bool
    let until: Double
    private let expires: Double?
    private let smart: Bool
    private var idleSince: Double?

    init(config: LidConfig, drill: Bool, uptime: Double, epoch: Double) {
        self.drill = drill
        smart = !drill && config.mode == "smart"
        let duration = Self.duration(config: config, drill: drill).map(Double.init)
        expires = duration.map { uptime + $0 }
        until = duration.map { epoch + $0 } ?? 0
    }

    var watchesAgents: Bool { smart }

    mutating func exitReason(at uptime: Double, agentsBusy: Bool) -> String? {
        if let expires, uptime >= expires {
            return drill ? "The closed-lid connection test finished." : "The keep-awake timer finished."
        }
        guard smart else { return nil }
        if agentsBusy {
            idleSince = nil
        } else {
            if let idleSince, uptime - idleSince >= Self.smartIdleSeconds {
                return "No Agent work remains."
            }
            if idleSince == nil { idleSince = uptime }
        }
        return nil
    }

    static func safetyReason(battery: Int, onBattery: Bool, floor: Int, thermal: ProcessInfo.ThermalState) -> String? {
        if thermal == .serious || thermal == .critical { return "The Mac is too hot to keep awake safely." }
        if onBattery && battery >= 0 && battery <= floor { return "The Mac reached the battery safety limit." }
        return nil
    }
}

func lidParseSleepDisabled(_ text: String) -> Bool? {
    var hasPowerSettings = false
    for line in text.split(whereSeparator: \.isNewline) {
        let fields = line.split(whereSeparator: \.isWhitespace)
        if fields.first == "SleepDisabled" {
            guard fields.count >= 2 else { return nil }
            return lidParseSwitch(fields[1])
        }
        if line.contains("Currently in use:") || line.contains("System-wide power settings:") {
            hasPowerSettings = true
        }
    }
    // macOS may omit SleepDisabled entirely when the global switch is off.
    return hasPowerSettings ? false : nil
}

enum LidBatteryPowerMode: String {
    case automatic = "0", low = "1", high = "2"
}

func lidParseBatteryPowerMode(_ text: String) -> LidBatteryPowerMode? {
    var battery = false
    var modern: Substring?
    for rawLine in text.split(whereSeparator: \.isNewline) {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.hasSuffix(":") {
            battery = line == "Battery Power:"
            continue
        }
        guard battery else { continue }
        let fields = line.split(whereSeparator: \.isWhitespace)
        let value = fields.count >= 2 ? fields[1] : ""
        if fields.first == "lowpowermode" {
            return lidParseSwitch(value).map { $0 ? .low : .automatic }
        }
        if fields.first == "powermode" && modern == nil { modern = value }
    }
    return modern.flatMap { LidBatteryPowerMode(rawValue: String($0)) }
}

private func lidParseSwitch(_ value: Substring) -> Bool? {
    switch value {
    case "0": return false
    case "1": return true
    default: return nil
    }
}
