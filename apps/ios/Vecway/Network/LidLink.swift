import Darwin
import Foundation

/// Rescue traffic never uses the active endpoint, IPv6 public fallback, or a tunnel.
struct LidLink {
    enum Failure: LocalizedError {
        case unsupported, noLAN, bluetoothUnavailable, notNearby, invalidReceipt, outcomeUnknown, refused(String)

        var errorDescription: String? {
            switch self {
            case .unsupported: return "不支持此合盖救援操作或传输方式"
            case .noLAN: return "没有已配对的局域网地址"
            case .bluetoothUnavailable: return "蓝牙不可用，或尚未允许 Vecway 使用蓝牙"
            case .notNearby: return "未找到可验证的已配对 Mac；请确认距离、蓝牙和桌面救援设置"
            case .invalidReceipt: return "Mac 返回的救援回执无法验证"
            case .outcomeUnknown: return "未收到操作回执；请先查看 Mac 当前状态再决定是否重试"
            case .refused(let message): return message
            }
        }
    }

    private let device: StoredCredentials
    private let transport: (any HTTPTransporting)?

    init(device: StoredCredentials, transport: (any HTTPTransporting)? = nil) {
        self.device = device
        self.transport = transport
    }

    func send(_ action: String, via: String) async throws -> [String: Any] {
        guard LidLinkWire.actions.contains(action) else { throw Failure.unsupported }
        guard !device.deviceToken.isEmpty else { throw TransportError.unpaired }
        try Task.checkCancellation()
        switch via {
        case "lan": return try await lan(action)
        case "ble": return try await bluetooth(action)
        case "auto":
            do { return try await lan(action) }
            catch Failure.noLAN { return try await bluetooth(action) }
            catch TransportError.unreachable(_) {
                // The pinned transport cannot distinguish a lost reply from a failed
                // connection. Never issue a second mutation across radio transports.
                guard action == "status" else { throw Failure.outcomeUnknown }
                return try await bluetooth(action)
            }
        default: throw Failure.unsupported
        }
    }

    private func bluetooth(_ action: String) async throws -> [String: Any] {
        try Task.checkCancellation()
        guard let command = LidLinkWire.actions.firstIndex(of: action) else { throw Failure.unsupported }
        return try await LidLinkBluetooth(key: LidLinkWire.pairingKey(device.deviceToken), command: UInt8(command)).send()
    }

    private func lan(_ action: String) async throws -> [String: Any] {
        guard let base = device.endpoints.lanTls, Self.isLocalURL(base) else { throw Failure.noLAN }
        let response = try await (transport ?? PinnedTransport()).send(
            channel: .lanTls, baseURL: base, path: "/api/lid", method: "POST",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: JSONSerialization.data(withJSONObject: ["action": action]), bearerToken: device.deviceToken,
            expectedCertSha256: device.pinnedCertSha256,
            timeout: action == "status" || action == "check" ? 4 : 35
        )
        let result = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        guard (200...299).contains(response.status) else {
            throw TransportError.httpError(status: response.status, message: result?["error"] as? String ?? "")
        }
        guard let result else { throw TransportError.invalidResponse }
        return result
    }

    private static func isLocalURL(_ base: String) -> Bool {
        // The desktop advertises a numeric IPv4 endpoint. Do not send a bearer to
        // DNS names (including DDNS), public addresses, loopback, or alternate paths.
        guard let url = URLComponents(string: base), url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/", let host = url.host else { return false }
        var address = in_addr()
        guard inet_pton(AF_INET, host, &address) == 1 else { return false }
        let raw = UInt32(bigEndian: address.s_addr)
        return raw >> 24 == 10 || raw >> 20 == 0xAC1 || raw >> 16 == 0xC0A8 || raw >> 16 == 0xA9FE
    }
}
