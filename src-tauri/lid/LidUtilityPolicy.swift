import Foundation

struct LidUtilityError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct LidProcessIdentity: Codable, Equatable {
    let pid: Int32
    let uid: UInt32
    let startSeconds: UInt64
    let startMicroseconds: UInt64

    func mayResume(current: Self?, stopped: Bool) -> Bool {
        stopped && self == current
    }
}

struct LidAppPolicy {
    private let pause: Set<String>
    private let keep: Set<String>
    private let aggressive: Bool

    init(_ config: [String: Any]) {
        pause = Set((config["pause"] as? [String] ?? []).map { $0.lowercased() })
        keep = Set((config["keep"] as? [String] ?? []).map { $0.lowercased() })
        aggressive = config["aggressive"] as? Bool ?? false
    }

    func protection(id: String, name: String, regular: Bool, system: Bool, servesAgent: Bool) -> String? {
        if system || !regular { return "System or background application" }
        let id = id.lowercased()
        if keep.contains(id) { return "Kept by your allowlist" }
        if servesAgent || Self.isServiceName(id) || Self.isServiceName(name) { return "Agent, terminal, or network service" }
        return nil
    }

    func pauses(id: String, protection: String?) -> Bool {
        protection == nil && (pause.contains(id.lowercased()) || aggressive)
    }

    static func isServiceName(_ value: String) -> Bool {
        let tokens = value.lowercased().split { !$0.isLetter && !$0.isNumber }
        let protected: Set<Substring> = [
            "vecway", "omp", "agent", "agents", "claude", "codex", "opencode", "gemini", "aider",
            "terminal", "iterm", "iterm2", "warp", "ghostty", "alacritty", "kitty", "wezterm",
            "vscode", "vscodium", "cursor", "windsurf", "zed", "xcode", "jetbrains",
            "bash", "zsh", "fish", "sh", "tmux", "screen", "ssh", "sshd", "node", "bun", "deno",
            "docker", "orbstack", "podman", "cloudflared", "tailscale", "tailscaled", "tunnel", "ngrok",
            "proxy", "proxyman", "mitmproxy", "charles", "fiddler", "surge", "clash", "clashx", "mihomo",
            "singbox", "shadowrocket", "v2ray", "v2rayu", "xray", "hysteria", "littlesnitch",
            "wireguard", "openvpn", "protonvpn", "vpn", "networkextension", "quantumult", "loon",
        ]
        return tokens.contains(where: protected.contains)
    }
}

struct LidNetworkPolicy {
    private(set) var retryAt: TimeInterval = 0
    private(set) var failures = 0
    private var disconnectedAt: TimeInterval?
    private var preferred: String?
    private var preferredAt: TimeInterval?

    mutating func shouldFailOver(now: TimeInterval, linked: Bool, lanRecent: Bool, internet: Bool) -> Bool {
        if linked || lanRecent || internet {
            disconnectedAt = nil
            return false
        }
        if disconnectedAt == nil { disconnectedAt = now }
        return now >= retryAt && now - (disconnectedAt ?? now) >= 12
    }

    mutating func stablePreferred(_ candidate: String?, now: TimeInterval) -> String? {
        if candidate != preferred {
            preferred = candidate
            preferredAt = now
            return nil
        }
        guard let candidate = candidate, let since = preferredAt, now - since >= 20, now >= retryAt else { return nil }
        return candidate
    }

    mutating func failed(now: TimeInterval) {
        failures = min(failures + 1, 5)
        retryAt = now + min(300, 15 * Double(1 << failures))
        preferred = nil
        preferredAt = nil
    }

    mutating func switched(now: TimeInterval) {
        self = Self()
        retryAt = now + 30
    }
}
