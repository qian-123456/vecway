import Darwin
import Foundation
import XCTest
#if canImport(VecwayCore)
@testable import VecwayCore
#elseif canImport(Vecway)
@testable import Vecway
#endif

final class BonjourDiscoveryTests: XCTestCase {
    func testOnlyLocalIPv4SocketAddressesAreEligibleForRescue() {
        func endpoint(_ ip: UInt32, port: UInt16 = 7790) -> String? {
            var socket = sockaddr_in()
            socket.sin_family = sa_family_t(AF_INET)
            socket.sin_addr.s_addr = ip.bigEndian
            socket.sin_port = port.bigEndian
            return withUnsafeBytes(of: socket) { BonjourDiscovery.localEndpoint(address: Data($0)) }
        }
        XCTAssertEqual(endpoint(0x0a000001), "https://10.0.0.1:7790")
        XCTAssertEqual(endpoint(0xac1f0001), "https://172.31.0.1:7790")
        XCTAssertEqual(endpoint(0xc0a80001), "https://192.168.0.1:7790")
        XCTAssertEqual(endpoint(0xa9fe0001), "https://169.254.0.1:7790")
        XCTAssertNil(endpoint(0xac200001))
        XCTAssertNil(endpoint(0x7f000001))
        XCTAssertNil(endpoint(0xc0a80001, port: 0))
    }

    func testWrongCertificateAdvertisementCannotBlockAuthenticatedMigration() async throws {
        let old = "https://192.168.1.20:7790"
        let impostor = "https://172.20.10.2:7790"
        let moved = "https://172.20.10.3:7790"
        let pin = Array(repeating: "8C", count: 32).joined(separator: ":")
        let store = InMemoryCredentialStore(initial: StoredCredentials(
            deviceToken: "paired-token", pinnedCertSha256: pin, endpoints: EndpointCandidates(lanTls: old)
        ))
        let transport = ProbeTransport { url, path, sentPin in
            XCTAssertEqual(sentPin, pin)
            if path == "/api/left/settings" {
                return TransportResponse(status: 200, headers: [:], body: Data("{\"mobile\":{\"lanTlsUrl\":\"\(old)\"}}".utf8))
            }
            if url == impostor {
                throw TransportError.pinMismatch(NativePinMismatch(
                    expectedSha256: pin, actualSha256: String(repeating: "0", count: 64),
                    host: "172.20.10.2", channel: .lanTls
                ))
            }
            if url == moved { return TransportResponse(status: 200, headers: [:], body: Data()) }
            throw TransportError.unreachable("old address is offline")
        }
        let manager = EndpointManager(store: store, transport: transport)
        let rejected = await manager.reprobeConnection(discover: { _ in [impostor] }, makeDiscoveryTransport: { transport })
        XCTAssertNil(rejected.pinMismatch)
        XCTAssertNil(rejected.activeUrl)
        XCTAssertEqual(try store.load()?.endpoints.lanTls, old)

        let recovered = await manager.reprobeConnection(discover: { _ in [impostor, moved] }, makeDiscoveryTransport: { transport })
        XCTAssertEqual(recovered.activeUrl, moved)
        XCTAssertEqual(recovered.certSha256, pin)
        XCTAssertEqual(try store.load()?.endpoints.lanTls, moved)
    }
}

private struct ProbeTransport: HTTPTransporting {
    let response: @Sendable (String, String, String?) throws -> TransportResponse

    func send(
        channel: NativeChannel, baseURL: String, path: String, method: String,
        headers: [String: String]?, body: Data?, bearerToken: String?, expectedCertSha256: String?, timeout: TimeInterval
    ) async throws -> TransportResponse {
        try response(baseURL, path, expectedCertSha256)
    }

    func pair(
        channel: NativeChannel, baseURL: String, code: String, deviceName: String?,
        expectedCertSha256: String?, timeout: TimeInterval
    ) async throws -> PairExchangeResponse {
        throw TransportError.unpaired
    }

    func invalidateSessions() {}
}
