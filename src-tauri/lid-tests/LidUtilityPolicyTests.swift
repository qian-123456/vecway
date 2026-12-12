import Foundation

@main
struct LidUtilityPolicyTests {
    static func main() {
        let apps = LidAppPolicy([
            "pause": ["com.example.target", "com.example.kept", "com.example.Omp"],
            "keep": ["COM.EXAMPLE.KEPT"], "aggressive": true,
        ])
        func classify(_ id: String, name: String = "Example", regular: Bool = true,
                      system: Bool = false, servesAgent: Bool = false) -> String? {
            apps.protection(id: id, name: name, regular: regular, system: system, servesAgent: servesAgent)
        }
        precondition(apps.pauses(id: "com.example.target", protection: classify("com.example.target")))
        precondition(apps.pauses(id: "com.example.unlisted", protection: classify("com.example.unlisted")))
        precondition(!apps.pauses(id: "com.example.kept", protection: classify("com.example.kept")))
        precondition(!apps.pauses(id: "com.example.Omp", protection: classify("com.example.Omp")))
        precondition(!apps.pauses(id: "com.example.target", protection: classify("com.example.target", servesAgent: true)))
        precondition(!apps.pauses(id: "com.example.target", protection: classify("com.example.target", regular: false)))
        precondition(!apps.pauses(id: "com.example.target", protection: classify("com.example.target", system: true)))
        precondition(!LidAppPolicy(["pause": ["com.example.target"]]).pauses(id: "com.example.unlisted", protection: nil))

        let stopped = LidProcessIdentity(pid: 314, uid: 501, startSeconds: 18, startMicroseconds: 513)
        let reused = LidProcessIdentity(pid: 314, uid: 501, startSeconds: 18, startMicroseconds: 514)
        precondition(!stopped.mayResume(current: reused, stopped: true))
        precondition(!stopped.mayResume(current: nil, stopped: true))
        precondition(!stopped.mayResume(current: stopped, stopped: false))
        precondition(stopped.mayResume(current: stopped, stopped: true))

        var wifi = LidNetworkPolicy()
        for time in stride(from: 0.0, through: 60.0, by: 5.0) {
            precondition(!wifi.shouldFailOver(now: time, linked: true, lanRecent: false, internet: false))
            precondition(!wifi.shouldFailOver(now: time, linked: false, lanRecent: true, internet: false))
            precondition(!wifi.shouldFailOver(now: time, linked: false, lanRecent: false, internet: true))
        }
        precondition(!wifi.shouldFailOver(now: 65, linked: false, lanRecent: false, internet: false))
        precondition(!wifi.shouldFailOver(now: 76, linked: false, lanRecent: false, internet: false))
        precondition(wifi.shouldFailOver(now: 77, linked: false, lanRecent: false, internet: false))
        wifi.failed(now: 77)
        precondition(!wifi.shouldFailOver(now: 106, linked: false, lanRecent: false, internet: false))
        precondition(wifi.shouldFailOver(now: 107, linked: false, lanRecent: false, internet: false))
        wifi.failed(now: 107)
        precondition(!wifi.shouldFailOver(now: 166, linked: false, lanRecent: false, internet: false))
        precondition(wifi.shouldFailOver(now: 167, linked: false, lanRecent: false, internet: false))

        wifi.switched(now: 200)
        precondition(wifi.stablePreferred("home", now: 230) == nil)
        precondition(wifi.stablePreferred("work", now: 249) == nil)
        precondition(wifi.stablePreferred("work", now: 268) == nil)
        precondition(wifi.stablePreferred(nil, now: 269) == nil)
        precondition(wifi.stablePreferred("work", now: 270) == nil)
        precondition(wifi.stablePreferred("work", now: 290) == "work")
    }
}
