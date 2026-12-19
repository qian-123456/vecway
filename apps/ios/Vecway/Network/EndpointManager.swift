import Foundation
#if canImport(Network)
import Network
#endif

/// Connection status snapshot matching the TypeScript `NativeEndpointStatus` bridge contract.
public struct NativeEndpointStatus: Codable, Equatable, Sendable {
    public let paired: Bool
    public let activeChannel: NativeChannel?
    public let activeUrl: String?
    public let preferredChannel: NativeChannel?
    public let certSha256: String?
    public let candidates: EndpointCandidates
    public let pinMismatch: NativePinMismatch?

    public init(
        paired: Bool,
        activeChannel: NativeChannel? = nil,
        activeUrl: String? = nil,
        preferredChannel: NativeChannel? = nil,
        certSha256: String? = nil,
        candidates: EndpointCandidates = EndpointCandidates(),
        pinMismatch: NativePinMismatch? = nil
    ) {
        self.paired = paired
        self.activeChannel = activeChannel
        self.activeUrl = activeUrl
        self.preferredChannel = preferredChannel
        self.certSha256 = certSha256
        self.candidates = candidates
        self.pinMismatch = pinMismatch
    }

    enum CodingKeys: String, CodingKey {
        case paired
        case activeChannel
        case activeUrl
        case preferredChannel
        case certSha256
        case candidates
        case pinMismatch
    }

    /// Explicitly encodes `null` for nullable fields so JS receives strict `null` rather than `undefined`.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(paired, forKey: .paired)
        if let activeChannel {
            try container.encode(activeChannel, forKey: .activeChannel)
        } else {
            try container.encodeNil(forKey: .activeChannel)
        }
        if let activeUrl {
            try container.encode(activeUrl, forKey: .activeUrl)
        } else {
            try container.encodeNil(forKey: .activeUrl)
        }
        if let preferredChannel {
            try container.encode(preferredChannel, forKey: .preferredChannel)
        } else {
            try container.encodeNil(forKey: .preferredChannel)
        }
        if let certSha256 {
            try container.encode(certSha256, forKey: .certSha256)
        } else {
            try container.encodeNil(forKey: .certSha256)
        }
        try container.encode(candidates, forKey: .candidates)
        if let pinMismatch {
            try container.encode(pinMismatch, forKey: .pinMismatch)
        } else {
            try container.encodeNil(forKey: .pinMismatch)
        }
    }
}

/// Partial update patch for `EndpointManager.updateEndpoints(_:)`.
/// `nil` = leave untouched; `.some(nil)` or `.some("")` = clear; `.some("https://...")` = update.
public struct EndpointUpdatePatch: Equatable, Sendable {
    public var lanTls: String??
    public var ipv6: String??
    public var tunnel: String??
    public var certSha256: String?

    public init(
        lanTls: String?? = nil,
        ipv6: String?? = nil,
        tunnel: String?? = nil,
        certSha256: String? = nil
    ) {
        self.lanTls = lanTls
        self.ipv6 = ipv6
        self.tunnel = tunnel
        self.certSha256 = certSha256
    }
}

/// Manages channel selection (`lan_tls` -> `ipv6_tls` || `tunnel`), pairing, candidate syncing,
/// network transition re-probing, and strict certificate pin-mismatch hard blocking.
public final class EndpointManager: @unchecked Sendable {
    private enum ProbeOutcome: Sendable {
        case reachable(channel: NativeChannel, url: String)
        case pinMismatch(NativePinMismatch)
        case unauthorized
        case unreachable
    }

    private struct SettingsSummaryResponse: Decodable {
        struct MobileSection: Decodable {
            let lanTlsUrl: String?
            let ipv6Url: String?
            let tunnelUrl: String?
            // SECURITY: `certSha256` from settings summary is deliberately NOT decoded for pinning.
            // Client MUST NEVER silently mutate `pinnedCertSha256` from a remote API response.
        }
        let mobile: MobileSection?
    }

    private let store: CredentialStore
    private let transport: HTTPTransporting
    private let lanProbeTimeout: TimeInterval
    private let remoteProbeTimeout: TimeInterval
    private let bonjour = BonjourDiscovery()

    private let lock = NSLock()
    private var cachedCredentials: StoredCredentials?
    private var activeChannel: NativeChannel?
    private var activeUrl: String?
    private var pinMismatch: NativePinMismatch?
    private var isUnauthorized = false
    private var stateGeneration: UInt64 = 0
    private var hasDiscoveredLanURL = false
    private var listeners: [UUID: @Sendable (NativeEndpointStatus) -> Void] = [:]

    public var onWillUnpair: (@Sendable () -> Void)?
    public var onUnauthorized: (@Sendable () -> Void)?
    public var onPinMismatchDetected: (@Sendable (NativePinMismatch) -> Void)?
    public var onActiveChannelChanged: (@Sendable (_ channel: NativeChannel?, _ url: String?) -> Void)?

    #if canImport(Network)
    private var pathMonitor: NWPathMonitor?
    private let pathQueue = DispatchQueue(label: "dev.vecway.mobile.network-path")
    private var lastPath: NWPath?
    #endif

    public init(
        store: CredentialStore,
        transport: HTTPTransporting = PinnedTransport(),
        lanProbeTimeout: TimeInterval = 1.5,
        remoteProbeTimeout: TimeInterval = 10.0
    ) {
        self.store = store
        self.transport = transport
        self.lanProbeTimeout = lanProbeTimeout
        self.remoteProbeTimeout = remoteProbeTimeout
        self.cachedCredentials = try? store.load()
    }

    deinit {
        stopNetworkMonitoring()
    }

    // MARK: - Observers & Snapshots

    @discardableResult
    public func addStatusListener(_ listener: @escaping @Sendable (NativeEndpointStatus) -> Void) -> UUID {
        let id = UUID()
        lock.lock()
        listeners[id] = listener
        lock.unlock()
        return id
    }

    public func removeStatusListener(_ id: UUID) {
        lock.lock()
        listeners.removeValue(forKey: id)
        lock.unlock()
    }

    public func currentCredentials() -> StoredCredentials? {
        lock.lock()
        defer { lock.unlock() }
        if cachedCredentials == nil {
            cachedCredentials = try? store.load()
        }
        return cachedCredentials
    }

    public func currentStatus() -> NativeEndpointStatus {
        lock.lock()
        defer { lock.unlock() }
        return buildStatusLocked()
    }

    public func activeConnection() -> (channel: NativeChannel, url: String, credentials: StoredCredentials)? {
        lock.lock()
        defer { lock.unlock() }
        guard pinMismatch == nil,
              let creds = cachedCredentials,
              let channel = activeChannel,
              let url = activeUrl else {
            return nil
        }
        return (channel, url, creds)
    }

    // MARK: - Pairing & Unpairing

    public func pair(payload: PairingPayload, deviceName: String? = nil) async throws -> NativeEndpointStatus {
        let attempts = payload.orderedPairingAttempts()
        guard !attempts.isEmpty else {
            throw PairingPayloadError.noEndpoints
        }

        var lastError: Error = TransportError.unreachable("无法连接到电脑，请检查网络后重试")
        var succeeded: (channel: NativeChannel, url: String, response: PairExchangeResponse)?

        for (idx, attempt) in attempts.enumerated() {
            let hasMoreCandidates = idx < attempts.count - 1
            let timeout: TimeInterval = (attempt.channel == .lanTls && hasMoreCandidates) ? 2.5 : 12.0
            do {
                let response = try await transport.pair(
                    channel: attempt.channel,
                    baseURL: attempt.url,
                    code: payload.code,
                    deviceName: deviceName,
                    expectedCertSha256: payload.certSha256,
                    timeout: timeout
                )
                succeeded = (attempt.channel, attempt.url, response)
                break
            } catch let error as TransportError {
                switch error {
                case .pinMismatch(let mismatch):
                    // SECURITY: Hard-stop on pin mismatch during pairing; NEVER fall back to another channel.
                    recordPinMismatch(mismatch)
                    throw error
                case .httpError(let status, _) where status == 400 || status == 401 || status == 403:
                    // Code rejected/expired or plaintext blocked — do not retry on other channels.
                    throw error
                case .plaintextForbidden, .missingCertificatePin, .invalidCertificatePin:
                    throw error
                default:
                    lastError = error
                }
            } catch {
                lastError = error
            }
        }

        guard let matched = succeeded else {
            throw lastError
        }

        let newCredentials = StoredCredentials(
            deviceToken: matched.response.token,
            pinnedCertSha256: payload.certSha256,
            endpoints: payload.endpoints,
            preferredTarget: payload.preferredTarget?.rawValue
        )
        let (status, changed, generation): (NativeEndpointStatus, Bool, UInt64) = try lock.withLock {
            try store.save(newCredentials)
            let didChange = activeChannel != matched.channel || activeUrl != matched.url
            cachedCredentials = newCredentials
            hasDiscoveredLanURL = false
            activeChannel = matched.channel
            activeUrl = matched.url
            pinMismatch = nil
            isUnauthorized = false
            stateGeneration &+= 1
            updateBonjourLocked()
            return (buildStatusLocked(), didChange, stateGeneration)
        }
        transport.invalidateSessions()

        notifyListeners(status)
        if changed {
            onActiveChannelChanged?(matched.channel, matched.url)
        }

        // Best-effort refresh of latest endpoint candidates after trusted pairing (NEVER touches certSha256).
        await syncCandidatesFromSettings(
            channel: matched.channel,
            baseURL: matched.url,
            credentials: newCredentials,
            expectedGeneration: generation
        )
        return currentStatus()
    }

    public func unpair() async throws {
        onWillUnpair?()
        let status: NativeEndpointStatus = try lock.withLock {
            try store.clearAll()
            cachedCredentials = nil
            hasDiscoveredLanURL = false
            activeChannel = nil
            activeUrl = nil
            pinMismatch = nil
            isUnauthorized = false
            stateGeneration &+= 1
            updateBonjourLocked()
            return buildStatusLocked()
        }
        transport.invalidateSessions()

        notifyListeners(status)
    }

    // MARK: - Endpoint Updates

    public func updateEndpoints(_ patch: EndpointUpdatePatch) async throws -> NativeEndpointStatus {
        guard var creds = currentCredentials() else {
            throw TransportError.unpaired
        }

        if let rawPin = patch.certSha256?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPin.isEmpty {
            guard CertificateFingerprint.parse(rawPin) != nil else {
                throw PairingPayloadError.invalidFingerprint
            }
            if let existingPin = creds.pinnedCertSha256 {
                // SECURITY: NEVER silently rotate or overwrite an already-pinned certificate fingerprint.
                guard existingPin == rawPin else {
                    throw TransportError.invalidCertificatePin
                }
            } else {
                creds.pinnedCertSha256 = rawPin
            }
        }

        var updated = creds.endpoints

        if let lanPatch = patch.lanTls {
            updated.lanTls = try validatePatchValue(lanPatch, field: "lanTls")
        }
        if let ipv6Patch = patch.ipv6 {
            updated.ipv6 = try validatePatchValue(ipv6Patch, field: "ipv6")
        }
        if let tunnelPatch = patch.tunnel {
            updated.tunnel = try validatePatchValue(tunnelPatch, field: "tunnel")
        }

        guard !updated.isEmpty else {
            throw PairingPayloadError.noEndpoints
        }
        if (updated.lanTls != nil || updated.ipv6 != nil) && creds.pinnedCertSha256 == nil {
            throw TransportError.missingCertificatePin(updated.lanTls != nil ? .lanTls : .ipv6Tls)
        }

        if let pref = creds.preferredChannel, updated.url(for: pref) == nil {
            creds.preferredChannel = nil
        }

        creds.endpoints = updated
        try lock.withLock {
            try store.save(creds)
            cachedCredentials = creds
            if patch.lanTls != nil { hasDiscoveredLanURL = false }
            stateGeneration &+= 1
            updateBonjourLocked()
        }

        return await reprobeConnection()
    }

    /// Explicitly switches the preferred connection channel (`nil` = auto priority) and probes immediately.
    public func switchChannel(_ preferred: NativeChannel?) async throws -> NativeEndpointStatus {
        if let mismatch = lock.withLock({ pinMismatch }) {
            throw TransportError.pinMismatch(mismatch)
        }

        guard var creds = currentCredentials() else {
            throw TransportError.unpaired
        }

        guard let target = preferred else {
            creds.preferredChannel = nil
            try lock.withLock {
                try store.save(creds)
                cachedCredentials = creds
                stateGeneration &+= 1
            }
            return await reprobeConnection()
        }

        guard let targetUrl = creds.endpoints.url(for: target), !targetUrl.isEmpty else {
            throw TransportError.unreachable("尚未配置\(target.displayName)地址")
        }
        if target.requiresCertificatePin && creds.pinnedCertSha256 == nil {
            throw TransportError.missingCertificatePin(target)
        }

        let switchGeneration: UInt64 = lock.withLock {
            stateGeneration &+= 1
            return stateGeneration
        }
        let timeout = target == .lanTls ? lanProbeTimeout : remoteProbeTimeout
        let outcome = await probeSingle(
            channel: target,
            url: targetUrl,
            credentials: creds,
            timeout: timeout
        )
        switch outcome {
        case .reachable(let ch, let url):
            if let mismatch = lock.withLock({ pinMismatch }) {
                throw TransportError.pinMismatch(mismatch)
            }
            guard currentCredentials() != nil else {
                throw TransportError.unpaired
            }
            let stale = lock.withLock { switchGeneration != stateGeneration }
            if stale {
                return currentStatus()
            }
            let latest: StoredCredentials? = try lock.withLock {
                guard switchGeneration == stateGeneration, pinMismatch == nil,
                      var latest = cachedCredentials else { return nil }
                latest.preferredChannel = target
                try store.save(latest)
                cachedCredentials = latest
                return latest
            }
            guard let latest else {
                return currentStatus()
            }
            return await finalizeConnectedChannel(
                channel: ch,
                url: url,
                credentials: latest,
                expectedGeneration: switchGeneration
            )

        case .pinMismatch(let mismatch):
            recordPinMismatch(mismatch)
            throw TransportError.pinMismatch(mismatch)

        case .unauthorized:
            markUnauthorized()
            throw TransportError.httpError(status: 401, message: "设备凭据已失效，请重新配对")

        case .unreachable:
            let message: String
            switch target {
            case .lanTls:
                message = "无法连接到\(target.displayName)，请确认手机与电脑在同一 Wi-Fi 且电脑端服务已开启"
            case .ipv6Tls:
                message = "无法连接到\(target.displayName)，请确认当前网络支持 IPv6 且电脑端服务已开启"
            case .tunnel:
                message = "无法连接到\(target.displayName)，请确认网络连接正常且电脑端公网通道已开启"
            }
            throw TransportError.unreachable(message)
        }
    }

    // MARK: - Channel Probing & Candidate Sync

    public func reprobeConnection() async -> NativeEndpointStatus {
        await reprobeConnection(
            discover: { [bonjour, lanProbeTimeout] waitForDiscovery in
                await bonjour.candidates(waitForDiscovery: waitForDiscovery, timeout: lanProbeTimeout)
            },
            makeDiscoveryTransport: { PinnedTransport() }
        )
    }

    func reprobeConnection(
        discover: (Bool) async -> [String],
        makeDiscoveryTransport: () -> HTTPTransporting
    ) async -> NativeEndpointStatus {
        let (credsOpt, generation): (StoredCredentials?, UInt64) = lock.withLock {
            if cachedCredentials == nil {
                cachedCredentials = try? store.load()
            }
            return (cachedCredentials, stateGeneration)
        }
        guard let creds = credsOpt else {
            let status: NativeEndpointStatus? = lock.withLock {
                guard generation == stateGeneration else { return nil }
                activeChannel = nil
                activeUrl = nil
                pinMismatch = nil
                return buildStatusLocked()
            }
            if let status {
                notifyListeners(status)
                return status
            }
            return currentStatus()
        }

        // SECURITY: Once a certificate pin mismatch is detected, stay hard-blocked until
        // the user explicitly re-pairs or unpairs. Never silently clear or fall back.
        if let blockedStatus: NativeEndpointStatus = lock.withLock({
            guard pinMismatch != nil else { return nil }
            activeChannel = nil
            activeUrl = nil
            return buildStatusLocked()
        }) {
            notifyListeners(blockedStatus)
            return blockedStatus
        }

        // Step 0: If the user selected a preferred channel, probe it first.
        let preferred = creds.preferredChannel
        if let preferred, let preferredUrl = creds.endpoints.url(for: preferred) {
            let outcome: ProbeOutcome
            if preferred == .lanTls {
                outcome = await probeLAN(
                    credentials: creds, generation: generation,
                    discover: discover, makeDiscoveryTransport: makeDiscoveryTransport
                )
            } else {
                outcome = await probeSingle(
                    channel: preferred, url: preferredUrl,
                    credentials: creds, timeout: remoteProbeTimeout
                )
            }
            if lock.withLock({ generation != stateGeneration }) {
                return currentStatus()
            }
            switch outcome {
            case .reachable(let ch, let url):
                var connectedGeneration = generation
                if ch != .lanTls,
                   case .reachable(_, let lanURL) = await probeDiscoveredLAN(
                       credentials: creds, generation: generation,
                       candidates: await discover(false), makeDiscoveryTransport: makeDiscoveryTransport
                   ) {
                    // Keep the explicit remote route while updating the LAN address used by rescue.
                    connectedGeneration = lock.withLock {
                        guard generation == stateGeneration else { return generation }
                        saveDiscoveredLanLocked(lanURL)
                        return stateGeneration
                    }
                }
                return await finalizeConnectedChannel(
                    channel: ch,
                    url: url,
                    credentials: creds,
                    expectedGeneration: connectedGeneration
                )
            case .pinMismatch(let mismatch):
                recordPinMismatch(mismatch)
                return currentStatus()
            case .unauthorized:
                markUnauthorized()
                return currentStatus()
            case .unreachable:
                break
            }
        }

        // Step 1: Fast-probe LAN TLS first (default 1.5s timeout), unless already probed above.
        if preferred != .lanTls || creds.endpoints.lanTls == nil {
            let lanOutcome = await probeLAN(
                credentials: creds, generation: generation,
                discover: discover, makeDiscoveryTransport: makeDiscoveryTransport
            )
            if lock.withLock({ generation != stateGeneration }) {
                return currentStatus()
            }
            switch lanOutcome {
            case .reachable(let ch, let url):
                return await finalizeConnectedChannel(
                    channel: ch,
                    url: url,
                    credentials: creds,
                    expectedGeneration: generation
                )
            case .pinMismatch(let mismatch):
                recordPinMismatch(mismatch)
                return currentStatus()
            case .unauthorized:
                markUnauthorized()
                return currentStatus()
            case .unreachable:
                break
            }
        }

        // Step 2: Parallel-probe remaining remote channels (IPv6 TLS and Cloudflare Tunnel).
        var remoteTargets: [(NativeChannel, String)] = []
        if preferred != .ipv6Tls, let ipv6Url = creds.endpoints.ipv6 {
            remoteTargets.append((.ipv6Tls, ipv6Url))
        }
        if preferred != .tunnel, let tunnelUrl = creds.endpoints.tunnel {
            remoteTargets.append((.tunnel, tunnelUrl))
        }

        if !remoteTargets.isEmpty {
            let outcomes = await withTaskGroup(of: (NativeChannel, ProbeOutcome).self) { group in
                for (channel, url) in remoteTargets {
                    group.addTask {
                        let outcome = await self.probeSingle(
                            channel: channel,
                            url: url,
                            credentials: creds,
                            timeout: self.remoteProbeTimeout
                        )
                        return (channel, outcome)
                    }
                }
                var collected: [NativeChannel: ProbeOutcome] = [:]
                for await (ch, outcome) in group {
                    collected[ch] = outcome
                }
                return collected
            }

            if lock.withLock({ generation != stateGeneration }) {
                return currentStatus()
            }

            // SECURITY: Pin mismatch on IPv6 TLS MUST hard-block immediately even if Tunnel succeeded.
            for (_, outcome) in outcomes {
                if case .pinMismatch(let mismatch) = outcome {
                    recordPinMismatch(mismatch)
                    return currentStatus()
                }
            }

            // Priority: ipv6_tls > tunnel.
            if case .reachable(let ch, let url) = outcomes[.ipv6Tls] {
                return await finalizeConnectedChannel(
                    channel: ch,
                    url: url,
                    credentials: creds,
                    expectedGeneration: generation
                )
            }
            if case .reachable(let ch, let url) = outcomes[.tunnel] {
                return await finalizeConnectedChannel(
                    channel: ch,
                    url: url,
                    credentials: creds,
                    expectedGeneration: generation
                )
            }
            for (_, outcome) in outcomes {
                if case .unauthorized = outcome {
                    markUnauthorized()
                    return currentStatus()
                }
            }
        }

        let offlineStatus: NativeEndpointStatus? = lock.withLock {
            guard generation == stateGeneration else { return nil }
            activeChannel = nil
            activeUrl = nil
            return buildStatusLocked()
        }
        guard let offlineStatus else {
            return currentStatus()
        }
        notifyListeners(offlineStatus)
        return offlineStatus
    }

    // MARK: - Authenticated Requests

    struct RequestNotSent: LocalizedError {
        let cause: TransportError
        var errorDescription: String? { cause.errorDescription }
    }

    public func performRequest(
        method: String,
        path: String,
        headers: [String: String]? = nil,
        body: Data? = nil,
        timeoutMs: Int? = nil
    ) async throws -> TransportResponse {
        if let mismatch = lock.withLock({ pinMismatch }) {
            throw RequestNotSent(cause: .pinMismatch(mismatch))
        }

        guard currentCredentials() != nil else {
            throw RequestNotSent(cause: .unpaired)
        }

        var conn = activeConnection()
        if conn == nil {
            _ = await reprobeConnection()
            if let mismatch = lock.withLock({ pinMismatch }) {
                throw RequestNotSent(cause: .pinMismatch(mismatch))
            }
            conn = activeConnection()
        }

        guard let active = conn else {
            throw RequestNotSent(cause: .unreachable("无法连接到电脑上的 Vecway 服务"))
        }

        let timeout = TimeInterval(max(timeoutMs ?? 30_000, 1_000)) / 1000.0
        do {
            let response = try await transport.send(
                channel: active.channel,
                baseURL: active.url,
                path: path,
                method: method,
                headers: headers,
                body: body,
                bearerToken: active.credentials.deviceToken,
                expectedCertSha256: active.credentials.pinnedCertSha256,
                timeout: timeout
            )
            if response.status == 401 {
                markUnauthorized()
            }
            return response
        } catch let error as TransportError {
            if case .pinMismatch(let mismatch) = error {
                recordPinMismatch(mismatch)
            }
            throw error
        }
    }

    // MARK: - Security & Auth Signals

    public func recordPinMismatch(_ mismatch: NativePinMismatch) {
        let status: NativeEndpointStatus
        lock.lock()
        pinMismatch = mismatch
        activeChannel = nil
        activeUrl = nil
        stateGeneration &+= 1
        status = buildStatusLocked()
        lock.unlock()

        onPinMismatchDetected?(mismatch)
        notifyListeners(status)
    }

    public func markUnauthorized() {
        let status: NativeEndpointStatus
        lock.lock()
        isUnauthorized = true
        status = buildStatusLocked()
        lock.unlock()

        onUnauthorized?()
        notifyListeners(status)
    }

    // MARK: - Network Path Monitoring

    public func startNetworkMonitoring() {
        #if canImport(Network)
        lock.lock()
        guard pathMonitor == nil else {
            lock.unlock()
            return
        }
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        updateBonjourLocked()
        lock.unlock()

        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.lock.lock()
            let previous = self.lastPath
            self.lastPath = path
            let shouldProbe = previous != nil
                && previous != path
                && path.status == .satisfied
                && self.cachedCredentials != nil
                && self.pinMismatch == nil
            if shouldProbe {
                self.bonjour.setBrowsing(false)
                self.updateBonjourLocked()
            }
            self.lock.unlock()

            if shouldProbe {
                Task { [weak self] in
                    _ = await self?.reprobeConnection()
                }
            }
        }
        monitor.start(queue: pathQueue)
        #endif
    }

    public func stopNetworkMonitoring() {
        #if canImport(Network)
        lock.lock()
        let monitor = pathMonitor
        pathMonitor = nil
        lastPath = nil
        updateBonjourLocked()
        lock.unlock()
        monitor?.cancel()
        #endif
    }

    // MARK: - Private Helpers

    private func updateBonjourLocked() {
        #if canImport(Network)
        let hasPin = cachedCredentials?.pinnedCertSha256.flatMap(CertificateFingerprint.parse) != nil
        bonjour.setBrowsing(pathMonitor != nil && hasPin) { [weak self] in
            Task { [weak self] in _ = await self?.reprobeConnection() }
        }
        #endif
    }

    private func probeLAN(
        credentials: StoredCredentials,
        generation: UInt64,
        discover: (Bool) async -> [String],
        makeDiscoveryTransport: () -> HTTPTransporting
    ) async -> ProbeOutcome {
        let configured = credentials.endpoints.lanTls
        var original: ProbeOutcome = .unreachable
        if let configured {
            original = await probeSingle(
                channel: .lanTls, url: configured, credentials: credentials, timeout: lanProbeTimeout
            )
        }
        let waitForDiscovery: Bool
        switch original {
        case .reachable, .unauthorized: return original
        case .pinMismatch: waitForDiscovery = true
        case .unreachable: waitForDiscovery = false
        }

        let discovery = await probeDiscoveredLAN(
            credentials: credentials, generation: generation,
            candidates: await discover(waitForDiscovery), makeDiscoveryTransport: makeDiscoveryTransport
        )
        if case .unreachable = discovery { return original }
        return discovery
    }

    private func probeDiscoveredLAN(
        credentials: StoredCredentials,
        generation: UInt64,
        candidates: [String],
        makeDiscoveryTransport: () -> HTTPTransporting
    ) async -> ProbeOutcome {
        let candidates = candidates.filter { $0 != credentials.endpoints.lanTls }
        guard !candidates.isEmpty, credentials.pinnedCertSha256 != nil, !Task.isCancelled,
              lock.withLock({ generation == stateGeneration && pinMismatch == nil }) else { return .unreachable }
        // A separate pinned session keeps failures from untrusted service records out of the normal channel.
        // URLSession does not send the request (including its bearer token) until the pinned TLS handshake succeeds.
        let discoveryTransport = makeDiscoveryTransport()
        return await withTaskGroup(of: ProbeOutcome.self) { group in
            for url in candidates {
                group.addTask {
                    await self.probeSingle(
                        channel: .lanTls, url: url, credentials: credentials,
                        timeout: self.lanProbeTimeout, using: discoveryTransport
                    )
                }
            }
            var result: ProbeOutcome = .unreachable
            for await outcome in group {
                switch outcome {
                case .reachable:
                    group.cancelAll()
                    return outcome
                case .unauthorized:
                    result = outcome
                case .pinMismatch, .unreachable:
                    break
                }
            }
            return result
        }
    }

    private func probeSingle(
        channel: NativeChannel,
        url: String,
        credentials: StoredCredentials,
        timeout: TimeInterval,
        using probeTransport: HTTPTransporting? = nil
    ) async -> ProbeOutcome {
        do {
            let response = try await (probeTransport ?? transport).send(
                channel: channel,
                baseURL: url,
                path: "/api/device",
                method: "GET",
                headers: ["Accept": "application/json"],
                body: nil,
                bearerToken: credentials.deviceToken,
                expectedCertSha256: credentials.pinnedCertSha256,
                timeout: timeout
            )
            if response.status == 401 {
                return .unauthorized
            }
            if (200...299).contains(response.status) {
                return .reachable(channel: channel, url: url)
            }
            return .unreachable
        } catch let error as TransportError {
            if case .pinMismatch(let mismatch) = error {
                return .pinMismatch(mismatch)
            }
            return .unreachable
        } catch {
            return .unreachable
        }
    }

    private func finalizeConnectedChannel(
        channel: NativeChannel,
        url: String,
        credentials: StoredCredentials,
        expectedGeneration: UInt64? = nil
    ) async -> NativeEndpointStatus {
        let result: (status: NativeEndpointStatus, changed: Bool, generation: UInt64)? = lock.withLock {
            if let expectedGeneration, expectedGeneration != stateGeneration {
                return nil
            }
            guard pinMismatch == nil, let latest = cachedCredentials else {
                return nil
            }
            if channel == .lanTls, url != credentials.endpoints.lanTls, url != latest.endpoints.lanTls {
                saveDiscoveredLanLocked(url)
            }
            let didChange = activeChannel != channel || activeUrl != url
            activeChannel = channel
            activeUrl = url
            isUnauthorized = false
            return (buildStatusLocked(), didChange, stateGeneration)
        }
        guard let result else {
            return currentStatus()
        }
        notifyListeners(result.status)
        if result.changed {
            onActiveChannelChanged?(channel, url)
        }

        await syncCandidatesFromSettings(
            channel: channel,
            baseURL: url,
            credentials: credentials,
            expectedGeneration: result.generation
        )
        return currentStatus()
    }

    private func saveDiscoveredLanLocked(_ url: String) {
        guard var latest = cachedCredentials else { return }
        latest.endpoints.lanTls = url
        try? store.save(latest)
        cachedCredentials = latest
        hasDiscoveredLanURL = true
        stateGeneration &+= 1
    }

    private func syncCandidatesFromSettings(
        channel: NativeChannel,
        baseURL: String,
        credentials: StoredCredentials,
        expectedGeneration: UInt64? = nil
    ) async {
        guard let response = try? await transport.send(
            channel: channel,
            baseURL: baseURL,
            path: "/api/left/settings",
            method: "GET",
            headers: ["Accept": "application/json"],
            body: nil,
            bearerToken: credentials.deviceToken,
            expectedCertSha256: credentials.pinnedCertSha256,
            timeout: remoteProbeTimeout
        ),
            (200...299).contains(response.status),
            let decoded = try? JSONDecoder().decode(SettingsSummaryResponse.self, from: response.body),
            let mobile = decoded.mobile else {
            return
        }

        let updatedStatus: NativeEndpointStatus? = lock.withLock {
            if let expectedGeneration, expectedGeneration != stateGeneration {
                return nil
            }
            guard var latest = cachedCredentials, pinMismatch == nil else {
                return nil
            }
            var updatedEndpoints = latest.endpoints

            // SECURITY: Only accept validated `https://` URLs, and NEVER populate pinned channels
            // if no pinned fingerprint exists. NEVER modify `latest.pinnedCertSha256`!
            if latest.pinnedCertSha256 != nil {
                if !hasDiscoveredLanURL,
                   let rawLan = mobile.lanTlsUrl,
                   let validLan = try? PairingPayload.validateHttpsEndpoint(rawLan, field: "lanTlsUrl") {
                    updatedEndpoints.lanTls = validLan
                }
                if let rawV6 = mobile.ipv6Url,
                   let validV6 = try? PairingPayload.validateHttpsEndpoint(rawV6, field: "ipv6Url") {
                    let currentIsDomain = updatedEndpoints.ipv6.map { !Self.isIPLiteralEndpoint($0) } ?? false
                    let incomingIsIP = Self.isIPLiteralEndpoint(validV6)
                    if !(currentIsDomain && incomingIsIP) {
                        updatedEndpoints.ipv6 = validV6
                    }
                }
            }
            if let rawTunnel = mobile.tunnelUrl,
               let validTunnel = try? PairingPayload.validateHttpsEndpoint(rawTunnel, field: "tunnelUrl") {
                let currentIsCustom = updatedEndpoints.tunnel.map { !Self.isTemporaryTryCloudflare($0) } ?? false
                let incomingIsTemp = Self.isTemporaryTryCloudflare(validTunnel)
                if !(currentIsCustom && incomingIsTemp) {
                    updatedEndpoints.tunnel = validTunnel
                }
            }

            guard updatedEndpoints != latest.endpoints else {
                return nil
            }

            latest.endpoints = updatedEndpoints
            try? store.save(latest)
            cachedCredentials = latest
            return buildStatusLocked()
        }

        if let updatedStatus { notifyListeners(updatedStatus) }
    }

    private func validatePatchValue(_ rawValue: String?, field: String) throws -> String? {
        guard let rawValue else { return nil }
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return try PairingPayload.normalizeHttpsEndpointInput(trimmed, field: field)
    }

    private static func isIPLiteralEndpoint(_ urlString: String) -> Bool {
        guard let host = URLComponents(string: urlString)?.host, !host.isEmpty else {
            return false
        }
        let bare = host.hasPrefix("[") && host.hasSuffix("]")
            ? String(host.dropFirst().dropLast())
            : host
        #if canImport(Network)
        return IPv4Address(bare) != nil || IPv6Address(bare) != nil
        #else
        return bare.contains(":") || bare.split(separator: ".").allSatisfy { Int($0) != nil }
        #endif
    }

    private static func isTemporaryTryCloudflare(_ urlString: String) -> Bool {
        guard let host = URLComponents(string: urlString)?.host?.lowercased() else {
            return false
        }
        return host == "trycloudflare.com" || host.hasSuffix(".trycloudflare.com")
    }

    private func buildStatusLocked() -> NativeEndpointStatus {
        guard let creds = cachedCredentials else {
            return NativeEndpointStatus(
                paired: false,
                activeChannel: nil,
                activeUrl: nil,
                preferredChannel: nil,
                certSha256: nil,
                candidates: EndpointCandidates(),
                pinMismatch: pinMismatch
            )
        }
        return NativeEndpointStatus(
            paired: true,
            activeChannel: pinMismatch == nil ? activeChannel : nil,
            activeUrl: pinMismatch == nil ? activeUrl : nil,
            preferredChannel: creds.preferredChannel,
            certSha256: creds.pinnedCertSha256,
            candidates: creds.endpoints,
            pinMismatch: pinMismatch
        )
    }

    private func notifyListeners(_ status: NativeEndpointStatus) {
        lock.lock()
        let currentListeners = Array(listeners.values)
        lock.unlock()
        for listener in currentListeners {
            listener(status)
        }
    }

}
