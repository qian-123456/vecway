import CryptoKit
import SwiftUI

@MainActor
final class LidConnectionModel: ObservableObject {
    enum Route: String, CaseIterable, Identifiable {
        case lan, ble

        var id: Self { self }
        var title: String { self == .lan ? "局域网" : "蓝牙" }
        var icon: String { self == .lan ? "wifi" : "antenna.radiowaves.left.and.right" }
    }

    enum Receipt {
        case passed(Date)
        case failed(String)
    }

    struct Status {
        let active: Bool
        let closed: Bool
        let drill: Bool
        let ticks: Int
        let ssid: String
        let online: Bool?
        let note: String
        let authorized: Bool
        let hotspot: String
        let until: TimeInterval
        let battery: Int?
        let networkNote: String
        let recoveryPending: Bool

        init(_ reply: [String: Any]) throws {
            guard let active = reply["active"] as? Bool,
                  let closed = reply["closed"] as? Bool,
                  let drill = reply["drill"] as? Bool,
                  let ticks = reply["ticks"] as? Int,
                  let ssid = reply["ssid"] as? String,
                  let recoveryPending = reply["recoveryPending"] as? Bool else {
                throw Problem("Mac 的状态回执不完整。请确认两端都已更新。")
            }
            self.active = active
            self.closed = closed
            self.drill = drill
            online = reply["online"] as? Bool
            note = reply["note"] as? String ?? ""
            self.ticks = ticks
            self.ssid = ssid
            authorized = reply["authorized"] as? Bool ?? false
            hotspot = (reply["config"] as? [String: Any])?["hotspot"] as? String ?? ""
            until = reply["until"] as? TimeInterval ?? 0
            battery = (reply["battery"] as? Int).flatMap { $0 < 0 ? nil : $0 }
            networkNote = reply["networkNote"] as? String ?? ""
            self.recoveryPending = recoveryPending
        }
    }

    private struct Recovery: Codable {
        let original: String
        var until: TimeInterval
    }

    enum Step {
        case close
        case switchNetwork
        case confirmHotspot(after: Int)
        case open
        case reconnect(verified: Bool)
        case recover
    }

    private struct Problem: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    @Published private(set) var status: Status?
    @Published private(set) var updatedAt: Date?
    @Published private(set) var receipts: [Route: Receipt] = [:]
    @Published private(set) var busy: String?
    @Published private(set) var message: String?
    @Published private(set) var step: Step?
    @Published private(set) var passed: Date?
    @Published private(set) var showReconnect = false

    private let currentCredentials: () -> StoredCredentials?
    private let deviceToken: String
    private let storageKey: String
    private let defaults = UserDefaults.standard
    private var recovery: Recovery?
    private var hotspot = ""

    var deadline: Date? { recovery.map { Date(timeIntervalSince1970: $0.until) } }
    var originalNetwork: String { recovery?.original ?? "" }
    var hotspotName: String { hotspot }
    var hasLAN: Bool { currentCredentials()?.endpoints.lanTls != nil }

    init(device: StoredCredentials, currentCredentials: @escaping () -> StoredCredentials?) {
        self.currentCredentials = currentCredentials
        deviceToken = device.deviceToken
        let identity = device.pinnedCertSha256 ?? device.deviceToken
        let key = "lid.connection.\(SHA256.hash(data: Data(identity.utf8)))"
        storageKey = key
        passed = defaults.object(forKey: key + ".passed") as? Date
        if let data = defaults.data(forKey: key),
           let previous = try? JSONDecoder().decode(Recovery.self, from: data) {
            recovery = previous
            step = .recover
        }
    }

    func refresh() async {
        await perform("正在读取状态…") { _ = try await self.send("status") }
    }

    func checkNetwork() async {
        await perform("正在检查 Mac 的网络…") {
            let (route, _) = try await self.reachableMac()
            let reply = try await self.send("check", via: route.rawValue)
            if reply.online == nil { self.message = "Mac 已收到检查请求，请稍后刷新状态。" }
        }
    }

    func reconnect(using connect: @MainActor () async -> Bool) async {
        await perform("正在重连对话…") {
            if await connect() {
                self.showReconnect = false
                self.message = "对话已重连。"
            } else {
                self.message = "对话尚未重连。请检查 iPhone 和 Mac 的 Wi-Fi，再试一次。"
            }
        }
    }

    func test(_ route: Route) async {
        await perform("正在测试\(route.title)…") {
            _ = try await self.probe(route)
        }
    }

    func changeNetwork(toHotspot: Bool) async {
        let action = toHotspot ? "hotspot" : "restore"
        await perform(toHotspot ? "正在用蓝牙联系 Mac…" : "正在联系 Mac…") {
            let route = toHotspot ? Route.ble : try await self.reachableMac().route
            self.showReconnect = true
            _ = try await self.send(action, via: route.rawValue)
            self.message = toHotspot
                ? "Mac 已收到换网请求。切换期间可能断开；可用蓝牙测试查看当前 Wi-Fi。"
                : "Mac 已收到恢复请求。等 Wi-Fi 切换后，重新测试局域网。"
        }
    }

    func stop() async {
        await perform("正在结束合盖运行…") {
            let (route, _) = try await self.reachableMac()
            self.showReconnect = true
            let reply = try await self.send("stop", via: route.rawValue)
            self.message = reply.active ? "Mac 尚未结束，请刷新状态。" : "合盖运行已结束。网络恢复可能需要几秒。"
        }
    }

    func startDrill() async {
        await perform("正在确认两种连接…") {
            let initial = try await self.probe(.lan)
            guard initial.authorized else {
                throw Problem("请在 Mac 上打开「合盖运行」并完成授权，再回来开始演练。")
            }
            guard !initial.active else {
                throw Problem("Mac 正在合盖运行。请先结束，再开始新的演练。")
            }
            guard !initial.ssid.isEmpty, !initial.hotspot.isEmpty, initial.ssid != initial.hotspot else {
                throw Problem("请让 Mac 先连上日常 Wi-Fi，并在 Mac 的「合盖运行」里保存另一个备用热点。")
            }
            _ = try await self.probe(.ble)
            self.hotspot = initial.hotspot
            self.saveRecovery(Recovery(original: initial.ssid, until: Date().timeIntervalSince1970 + 300))
            self.step = .recover
            let reply = try await self.send("rehearse", via: "lan")
            guard reply.active, reply.drill, reply.until > Date().timeIntervalSince1970 else {
                throw Problem("未确认 Mac 已开始 5 分钟演练。请先检查并恢复。")
            }
            self.saveRecovery(Recovery(original: initial.ssid, until: reply.until))
            self.step = .close
        }
    }

    func verifyClosed() async {
        await perform("正在听取两次蓝牙回执…") {
            let first = try await self.probe(.ble)
            try self.requireDrill(first)
            guard first.closed else { throw Problem("Mac 还开着。请合上盖子，再试一次。") }
            try await Task.sleep(nanoseconds: 3_000_000_000)
            let second = try await self.probe(.ble)
            try self.requireDrill(second)
            guard second.closed, second.ticks > first.ticks else {
                throw Problem("未观察到合盖时后台继续运行。请保持合盖，再试一次。")
            }
            self.step = .switchNetwork
        }
    }

    func switchDrillNetwork() async {
        await perform("正在通过蓝牙切换热点…") {
            let before = try await self.probe(.ble)
            try self.requireDrill(before)
            guard before.closed else {
                self.step = .close
                throw Problem("请合上 Mac，再验证合盖运行。")
            }
            guard before.ssid == self.originalNetwork else {
                throw Problem("Mac 已离开演练起点，无法验证本次换网。请中止演练并恢复。")
            }
            // The command can reach the Mac even if its reply is lost while networks change.
            self.step = .confirmHotspot(after: before.ticks)
            self.showReconnect = true
            _ = try await self.send("hotspot", via: "ble")
            self.message = "Mac 已收到换网请求。稍后查看实际热点回执。"
        }
    }

    func verifyHotspot(after ticks: Int) async {
        await perform("正在读取蓝牙换网回执…") {
            try self.confirmHotspot(try await self.probe(.ble), after: ticks)
        }
    }

    func verifyOpened() async {
        await perform("正在开盖恢复…") {
            let (route, reply) = try await self.reachableMac()
            guard !reply.closed else { throw Problem("Mac 还合着盖子。请开盖后再试。") }
            self.step = .reconnect(verified: true)
            try await self.finishRecovery(from: reply, via: route)
        }
    }

    func verifyReconnection(verified: Bool) async {
        await perform("正在验证局域网已恢复…") {
            let reply = try await self.probe(.lan)
            guard !reply.active, !reply.drill else {
                throw Problem("Mac 仍在合盖运行。请先结束运行，再验证局域网。")
            }
            guard !reply.recoveryPending else {
                throw Problem("Mac 的恢复尚未完成。请点击「重试恢复」，或在 Mac 的「合盖运行」中处理恢复提示。")
            }
            guard reply.ssid == self.originalNetwork else {
                throw Problem("请在 Mac 上检查 Wi-Fi，让两端都回到「\(self.originalNetwork)」，再验证局域网。")
            }
            self.saveRecovery(nil)
            self.step = nil
            if verified {
                let date = Date()
                self.passed = date
                self.defaults.set(date, forKey: self.storageKey + ".passed")
                self.message = "演练通过：合盖心跳、蓝牙热点回执和局域网重连均已验证。"
            } else {
                self.message = "已结束演练并恢复原 Wi-Fi。未记录为通过。"
            }
        }
    }

    func abortDrill() async {
        await perform("正在中止演练…") {
            self.step = .recover
            let (route, reply) = try await self.reachableMac()
            try await self.finishRecovery(from: reply, via: route)
            self.step = .reconnect(verified: false)
        }
    }

    func retryRecovery() async {
        await perform("正在重试恢复…") {
            let (route, reply) = try await self.reachableMac()
            try await self.finishRecovery(from: reply, via: route)
        }
    }

    private func finishRecovery(from status: Status, via route: Route) async throws {
        guard !status.active || status.drill else {
            throw Problem("Mac 正在进行另一次合盖运行。请在 Mac 上结束运行后再验证。")
        }
        if status.drill || status.recoveryPending {
            showReconnect = true
            do {
                let stopped = try await send("stop", via: route.rawValue)
                guard !stopped.active, !stopped.drill, !stopped.recoveryPending else {
                    throw Problem("Mac 尚未完成恢复。")
                }
            } catch {
                throw Problem("\(error.localizedDescription) 请保持 Mac 开盖，重试恢复，或在 Mac 的「合盖运行」中处理恢复提示。")
            }
        }
        message = "请让两端回到「\(originalNetwork)」，再验证局域网。"
    }

    private func confirmHotspot(_ reply: Status, after ticks: Int) throws {
        try requireDrill(reply)
        guard reply.closed else {
            step = .recover
            throw Problem("未能在合盖时确认热点。请中止演练并恢复。")
        }
        if reply.ssid == hotspot && reply.ticks > ticks {
            step = .open
        } else {
            if reply.ssid == hotspot {
                message = "已看到热点，但还没确认后台仍在运行。保持合盖，几秒后再查看。"
            } else {
                message = reply.networkNote.isEmpty
                    ? "还未看到 Mac 连上热点。保持合盖和热点开启，稍后再查看。"
                    : reply.networkNote
            }
        }
    }

    private func requireDrill(_ reply: Status) throws {
        guard reply.active, reply.drill, let deadline, deadline > Date() else {
            step = .recover
            throw Problem("当前演练已结束或已超时。请确认 Mac 和 Wi-Fi 已恢复。")
        }
    }

    private func saveRecovery(_ value: Recovery?) {
        recovery = value
        defaults.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: storageKey)
    }

    private func probe(_ route: Route) async throws -> Status {
        do {
            let result = try await send("status", via: route.rawValue)
            receipts[route] = .passed(Date())
            return result
        } catch {
            receipts[route] = .failed(error.localizedDescription)
            throw error
        }
    }

    private func reachableMac() async throws -> (route: Route, status: Status) {
        do {
            return (.lan, try await send("status", via: Route.lan.rawValue))
        } catch LidLink.Failure.noLAN {
            return (.ble, try await send("status", via: Route.ble.rawValue))
        } catch TransportError.unreachable(_) {
            return (.ble, try await send("status", via: Route.ble.rawValue))
        }
    }

    private func send(_ action: String, via: String = "auto") async throws -> Status {
        guard let device = currentCredentials(), device.deviceToken == deviceToken else {
            throw Problem("设备配对已变更。请关闭并重新打开此页面。")
        }
        let reply = try await LidLink(device: device).send(action, via: via)
        let result = try Status(reply)
        if let old = status?.ssid, !old.isEmpty, old != result.ssid, !result.ssid.isEmpty {
            showReconnect = true
        }
        status = result
        updatedAt = Date()
        return result
    }

    private func perform(_ label: String, _ work: () async throws -> Void) async {
        guard busy == nil else { return }
        busy = label
        message = nil
        defer { busy = nil }
        do {
            try await work()
        } catch {
            message = error.localizedDescription
        }
    }
}
