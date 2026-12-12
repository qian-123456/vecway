import Darwin
import Foundation

/// Service records are route hints only. EndpointManager authenticates every candidate with the pairing pin.
final class BonjourDiscovery: NSObject, NetServiceBrowserDelegate, NetServiceDelegate, @unchecked Sendable {
    private static let type = "_vecway-lid._tcp."
    private let lock = NSLock()
    private var urls = Set<String>()
    private var browsing = false
    private var waiters: [UUID: AsyncStream<Void>.Continuation] = [:]

    // Foundation's Bonjour delegates are scheduled on the main run loop.
    private var browser: NetServiceBrowser?
    private var services: [String: NetService] = [:]
    private var resolved: [String: Set<String>] = [:]
    private var onNewAddress: (@Sendable () -> Void)?

    func setBrowsing(_ enabled: Bool, onNewAddress: (@Sendable () -> Void)? = nil) {
        DispatchQueue.main.async {
            if enabled, self.browser == nil {
                let browser = NetServiceBrowser()
                browser.delegate = self
                self.browser = browser
                self.onNewAddress = onNewAddress
                self.lock.withLock { self.browsing = true }
                browser.searchForServices(ofType: Self.type, inDomain: "local.")
            } else if !enabled, let browser = self.browser {
                browser.stop()
                self.browser = nil
                self.onNewAddress = nil
                for service in self.services.values { service.stop() }
                self.services.removeAll()
                self.resolved.removeAll()
                self.lock.withLock {
                    self.browsing = false
                    self.urls.removeAll()
                    self.finishWaitersLocked()
                }
            }
        }
    }

    func candidates(waitForDiscovery: Bool, timeout: TimeInterval) async -> [String] {
        if waitForDiscovery {
            let id = UUID()
            let arrival = AsyncStream<Void> { continuation in
                lock.withLock {
                    if browsing && urls.isEmpty {
                        waiters[id] = continuation
                    } else {
                        continuation.finish()
                    }
                }
            }
            defer { _ = lock.withLock { waiters.removeValue(forKey: id) } }
            await withTaskGroup(of: Void.self) { group in
                group.addTask { for await _ in arrival {} }
                group.addTask { try? await Task.sleep(for: .seconds(timeout)) }
                _ = await group.next()
                group.cancelAll()
            }
        }
        return lock.withLock { urls.sorted() }
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        let key = service.name
        guard browser === self.browser, services[key] == nil else { return }
        services[key] = service
        service.delegate = self
        service.resolve(withTimeout: 3)
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        guard browser === self.browser else { return }
        services.removeValue(forKey: service.name)?.stop()
        if resolved.removeValue(forKey: service.name) != nil { refreshAddresses() }
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        guard services[sender.name] === sender else { return }
        let endpoints = Set((sender.addresses ?? []).compactMap(Self.localEndpoint))
        if !endpoints.isEmpty, endpoints != resolved[sender.name] {
            resolved[sender.name] = endpoints
            refreshAddresses()
        }
    }

    private func refreshAddresses() {
        let updated = resolved.values.reduce(into: Set<String>()) { $0.formUnion($1) }
        let added = lock.withLock {
            let added = !updated.isSubset(of: urls)
            urls = updated
            if added { finishWaitersLocked() }
            return added
        }
        if added { onNewAddress?() }
    }

    private func finishWaitersLocked() {
        for waiter in waiters.values { waiter.finish() }
        waiters.removeAll()
    }

    static func localEndpoint(address: Data) -> String? {
        guard address.count >= MemoryLayout<sockaddr_in>.size else { return nil }
        let socket = address.withUnsafeBytes { $0.loadUnaligned(as: sockaddr_in.self) }
        guard Int32(socket.sin_family) == AF_INET else { return nil }
        let ip = UInt32(bigEndian: socket.sin_addr.s_addr)
        let port = UInt16(bigEndian: socket.sin_port)
        guard port != 0,
              ip >> 24 == 10 || ip >> 20 == 0xac1 || ip >> 16 == 0xc0a8 || ip >> 16 == 0xa9fe else { return nil }
        return "https://\(ip >> 24).\((ip >> 16) & 255).\((ip >> 8) & 255).\(ip & 255):\(port)"
    }
}
