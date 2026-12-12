import Foundation

@main
struct LidPowerPolicyTests {
    static func main() throws {
        func config(_ changes: [String: Any] = [:]) throws -> LidConfig {
            try LidConfig(LidConfig.defaults.merging(changes) { _, value in value })
        }
        func rejects(_ changes: [String: Any]) -> Bool {
            do { _ = try config(changes); return false }
            catch is LidFailure { return true }
            catch { return false }
        }

        precondition(rejects(["mode": "forever"]))
        precondition(rejects(["mode": NSNull()]))
        precondition(rejects(["batteryFloor": true]))
        precondition(rejects(["lock": 1]))
        precondition(rejects(["minutes": 15.5]))
        precondition(rejects(["minutes": 1441]))
        precondition(rejects(["hotspot": String(repeating: "网", count: 11)]))
        precondition(rejects(["pause": ["curl && exit"]]))
        let supported = try config(["minutes": 1440, "batteryFloor": 100])
        precondition(supported.minutes == 1440 && supported.batteryFloor == 100)

        let timed = try config(["mode": "timed", "minutes": 1])
        var timer = LidRunPolicy(config: timed, drill: false, uptime: 10, epoch: 2_000)
        precondition(timer.until == 2_060)
        precondition(timer.exitReason(at: 69.9, agentsBusy: false) == nil)
        precondition(timer.exitReason(at: 70, agentsBusy: true) != nil)

        let manual = try config(["mode": "manual", "minutes": 1])
        var manualRun = LidRunPolicy(config: manual, drill: false, uptime: 10, epoch: 2_000)
        precondition(manualRun.until == 0 && manualRun.exitReason(at: 999_999, agentsBusy: false) == nil)
        var rehearsal = LidRunPolicy(config: manual, drill: true, uptime: 10, epoch: 2_000)
        precondition(rehearsal.drill && rehearsal.until == 2_300)
        precondition(rehearsal.exitReason(at: 309.99, agentsBusy: false) == nil)
        precondition(rehearsal.exitReason(at: 310, agentsBusy: true) != nil)

        let smart = try config(["mode": "smart"])
        var smartRun = LidRunPolicy(config: smart, drill: false, uptime: 50, epoch: 2_000)
        precondition(smartRun.until == 0)
        precondition(smartRun.exitReason(at: 500, agentsBusy: true) == nil)
        precondition(smartRun.exitReason(at: 501, agentsBusy: false) == nil)
        precondition(smartRun.exitReason(at: 510, agentsBusy: true) == nil)
        precondition(smartRun.exitReason(at: 511, agentsBusy: false) == nil)
        precondition(smartRun.exitReason(at: 520.999, agentsBusy: false) == nil)
        precondition(smartRun.exitReason(at: 521, agentsBusy: false) != nil)

        precondition(LidRunPolicy.safetyReason(battery: 20, onBattery: true, floor: 20, thermal: .nominal) != nil)
        precondition(LidRunPolicy.safetyReason(battery: 21, onBattery: true, floor: 20, thermal: .nominal) == nil)
        precondition(LidRunPolicy.safetyReason(battery: 10, onBattery: false, floor: 20, thermal: .nominal) == nil)
        precondition(LidRunPolicy.safetyReason(battery: -1, onBattery: true, floor: 20, thermal: .fair) == nil)
        precondition(LidRunPolicy.safetyReason(battery: 100, onBattery: false, floor: 20, thermal: .serious) != nil)
        precondition(LidRunPolicy.safetyReason(battery: 100, onBattery: false, floor: 20, thermal: .critical) != nil)

        precondition(lidParseSleepDisabled("System-wide power settings:\n SleepDisabled 1") == true)
        precondition(lidParseSleepDisabled("Currently in use:\n sleep 1") == false)
        precondition(lidParseSleepDisabled("Currently in use:\n SleepDisabled 10") == nil)
        precondition(lidParseSleepDisabled("invalid pmset output") == nil)
        precondition(lidParseBatteryPowerMode("Battery Power:\n powermode 0\nAC Power:\n powermode 2") == .automatic)
        precondition(lidParseBatteryPowerMode("Battery Power:\n lowpowermode 1\nAC Power:\n lowpowermode 0") == .low)
        precondition(lidParseBatteryPowerMode("AC Power:\n lowpowermode 1") == nil)
        precondition(lidParseBatteryPowerMode("Battery Power:\n powermode 2") == .high)
        precondition(lidParseBatteryPowerMode("Battery Power:\n lowpowermode 2\n powermode 0") == nil)
    }
}
