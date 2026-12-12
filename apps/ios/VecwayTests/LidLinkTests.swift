import Foundation
import XCTest
#if SWIFT_PACKAGE
@testable import VecwayCore
#else
@testable import Vecway
#endif

final class LidLinkTests: XCTestCase {
    func testPairingKeyAndCommandProofMatchWireFixture() {
        let key = LidLinkWire.pairingKey("paired-demo-token")
        XCTAssertEqual(hex(key), "28eab3d8622d804ee68433daf88beda381c2be16d23476ac992910200f3847d0")
        let original = Data(0..<24) + Data([5])
        let proof = LidLinkWire.tag(3, original, key: key)
        XCTAssertEqual(hex(proof), "f314a968ef69bd02bfba97db4f2a535a426d77047c74704559f03e0823d216c5")
        XCTAssertTrue(LidLinkWire.verify(proof, 3, original, key: key))
        XCTAssertFalse(LidLinkWire.verify(proof, 2, original, key: key))
        XCTAssertFalse(LidLinkWire.verify(proof, 3, Data(1...24) + Data([5]), key: key))
        XCTAssertFalse(LidLinkWire.verify(proof, 3, Data(0..<24) + Data([4]), key: key))
    }

    func testReceiptCannotBeReplayedForAnotherChallengeActionOrPairing() throws {
        let key = LidLinkWire.pairingKey("paired-demo-token")
        let challenge = Data(0..<24)
        let receipt = Data(#"{"active":true,"ticks":12}"#.utf8)
        // Fixed ChaCha20-Poly1305 vector produced independently of CryptoKit.
        let encrypted = Data([
            0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b,
            0xc2, 0xa4, 0xda, 0xe8, 0x7a, 0x60, 0x8d, 0xce, 0xaa, 0xf4, 0x24, 0x24,
            0xf9, 0xf7, 0xe3, 0xd7, 0x46, 0x68, 0x36, 0x32, 0xa5, 0x7a, 0x90, 0xf9,
            0x21, 0x50, 0xea, 0x8b, 0x82, 0x27, 0x33, 0x9e, 0xfd, 0xca, 0x01, 0x5e,
            0x7d, 0x18, 0x10, 0xd9, 0x92, 0x1a,
        ])
        XCTAssertEqual(try LidLinkWire.open(encrypted, transcript: challenge, command: 0, key: key), receipt)
        XCTAssertThrowsError(try LidLinkWire.open(encrypted, transcript: Data(1...24), command: 0, key: key))
        XCTAssertThrowsError(try LidLinkWire.open(encrypted, transcript: challenge, command: 1, key: key))
        XCTAssertThrowsError(try LidLinkWire.open(encrypted, transcript: challenge, command: 0,
                                                key: LidLinkWire.pairingKey("different-device")))
        var altered = encrypted
        altered[altered.startIndex + LidLinkWire.nonceBytes] ^= 1
        XCTAssertThrowsError(try LidLinkWire.open(altered, transcript: challenge, command: 0, key: key))
    }

    func testFragmentedReceiptRejectsSkippedRepeatedAndOversizePackets() throws {
        let payload = Data(repeating: 137, count: 137)
        let packets = try LidLinkWire.packets(payload, mtu: 20)
        var frames = LidLinkWire.Frames()
        XCTAssertThrowsError(try frames.receive(packets[1], limit: payload.count))
        XCTAssertNil(try frames.receive(packets[0], limit: payload.count))
        XCTAssertThrowsError(try frames.receive(packets[0], limit: payload.count))
        for packet in packets.dropFirst().dropLast() {
            XCTAssertNil(try frames.receive(packet, limit: payload.count))
        }
        let final = try XCTUnwrap(packets.last)
        XCTAssertThrowsError(try frames.receive(final, limit: payload.count - 1))
        XCTAssertEqual(try frames.receive(final, limit: payload.count), payload)
    }

    func testLANUsesOnlyPairedLocalPinnedEndpoint() async throws {
        let pin = Array(repeating: "01", count: 32).joined(separator: ":")
        let device = StoredCredentials(deviceToken: "demo", pinnedCertSha256: pin, endpoints: EndpointCandidates(
            lanTls: "https://172.20.10.3:18433", ipv6: "https://v6.example.com", tunnel: "https://example.com"
        ))
        let transport = LIDTestTransport { request in
            XCTAssertEqual(request.channel, .lanTls)
            XCTAssertEqual(request.base, "https://172.20.10.3:18433")
            XCTAssertEqual(request.path, "/api/lid")
            XCTAssertEqual(request.method, "POST")
            XCTAssertEqual(request.token, "demo")
            XCTAssertEqual(request.pin, pin)
            let body = try XCTUnwrap(request.body)
            XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["action": "stop"])
            return TransportResponse(status: 409, headers: [:], body: Data(#"{"error":"恢复失败"}"#.utf8))
        }
        do {
            _ = try await LidLink(device: device, transport: transport).send("stop", via: "lan")
            XCTFail("HTTP refusal must not look like a successful snapshot")
        } catch let error as TransportError {
            XCTAssertEqual(error, .httpError(status: 409, message: "恢复失败"))
        }
    }

    func testLANRefusesPublicOrUnpairedAddressWithoutContactingServer() async throws {
        let transport = LIDTestTransport { _ in
            XCTFail("A LAN rescue must not send credentials to a nonlocal endpoint")
            throw TransportError.unpaired
        }
        let addresses: [String?] = [nil, "https://8.8.8.8", "https://fake.local", "https://127.0.0.1"]
        for address in addresses {
            let device = StoredCredentials(deviceToken: "demo", pinnedCertSha256: nil,
                                           endpoints: EndpointCandidates(lanTls: address, tunnel: "https://example.com"))
            do {
                _ = try await LidLink(device: device, transport: transport).send("status", via: "lan")
                XCTFail("Expected the nonlocal LAN address to be refused")
            } catch LidLink.Failure.noLAN {}
        }
    }

    func testAutoNeverRepeatsMutationAfterAmbiguousLANFailure() async throws {
        let pin = Array(repeating: "01", count: 32).joined(separator: ":")
        let device = StoredCredentials(deviceToken: "demo", pinnedCertSha256: pin,
                                       endpoints: EndpointCandidates(lanTls: "https://192.168.0.40"))
        let transport = LIDTestTransport { _ in throw TransportError.unreachable("reply lost") }
        do {
            _ = try await LidLink(device: device, transport: transport).send("hotspot", via: "auto")
            XCTFail("Missing receipts must not be accepted as success")
        } catch LidLink.Failure.outcomeUnknown {
            // No BLE operation, even if the POST might already have executed.
        }
    }

    private func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
}

private struct LIDTestTransport: HTTPTransporting {
    struct Request {
        let channel: NativeChannel
        let base: String
        let path: String
        let method: String
        let body: Data?
        let token: String?
        let pin: String?
    }

    let respond: @Sendable (Request) throws -> TransportResponse

    func send(channel: NativeChannel, baseURL: String, path: String, method: String, headers: [String: String]?,
              body: Data?, bearerToken: String?, expectedCertSha256: String?, timeout: TimeInterval) async throws -> TransportResponse {
        try respond(Request(channel: channel, base: baseURL, path: path, method: method, body: body,
                            token: bearerToken, pin: expectedCertSha256))
    }

    func pair(channel: NativeChannel, baseURL: String, code: String, deviceName: String?,
              expectedCertSha256: String?, timeout: TimeInterval) async throws -> PairExchangeResponse {
        XCTFail("Rescue must not pair through the transport")
        throw TransportError.unpaired
    }

    func invalidateSessions() {}
}
