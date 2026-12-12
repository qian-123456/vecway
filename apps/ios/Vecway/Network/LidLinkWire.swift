import CoreBluetooth
import CryptoKit
import Foundation

// Both Swift targets compile this wire format independently. Every message is
// framed as [sequence, final, payload...] and starts at sequence zero.
enum LidLinkWire {
    static let service = CBUUID(string: "BE41AE23-21D3-4D35-9284-188C69B54FFA")
    static let input = CBUUID(string: "BE41AE23-21D3-4D35-9284-188C69B54FFB")
    static let output = CBUUID(string: "BE41AE23-21D3-4D35-9284-188C69B54FFC")
    static let nonceBytes = 12
    static let tagBytes = 32
    static let maxMessage = 4096
    static let actions = ["status", "check", "stop", "rehearse", "hotspot", "restore"]

    struct Frames {
        private var bytes = Data()
        private var sequence = 0

        mutating func receive(_ packet: Data, limit: Int) throws -> Data? {
            guard packet.count >= 3, packet.count <= 512, sequence < 256,
                  Int(packet[packet.startIndex]) == sequence,
                  packet[packet.startIndex + 1] <= 1,
                  bytes.count + packet.count - 2 <= limit else { throw Invalid.packet }
            bytes.append(contentsOf: packet.dropFirst(2))
            if packet[packet.startIndex + 1] == 1 {
                let completed = bytes
                self = Frames()
                return completed
            }
            sequence += 1
            return nil
        }
    }

    enum Invalid: Error { case packet }

    static func packets(_ data: Data, mtu: Int) throws -> [Data] {
        let width = min(mtu, 512) - 2
        guard !data.isEmpty, data.count <= maxMessage, width > 0,
              (data.count + width - 1) / width <= 256 else { throw Invalid.packet }
        return stride(from: 0, to: data.count, by: width).enumerated().map { index, start in
            let end = min(start + width, data.count)
            return Data([UInt8(index), end == data.count ? 1 : 0]) + data.dropFirst(start).prefix(end - start)
        }
    }

    static func pairingKey(_ token: String) -> Data {
        let tokenHash = SHA256.hash(data: Data(token.utf8))
        return Data(SHA256.hash(data: Data("vecway-lid-v1:".utf8) + Data(tokenHash)))
    }

    // Tags bind roles so neither a greeting nor a proof can be reflected as a command.
    static func tag(_ role: UInt8, _ transcript: Data, key: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data([role]) + transcript, using: SymmetricKey(data: key)))
    }

    static func verify(_ proof: Data, _ role: UInt8, _ transcript: Data, key: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: Data([role]) + transcript,
                                              using: SymmetricKey(data: key))
    }

    static func open(_ receipt: Data, transcript: Data, command: UInt8, key: Data) throws -> Data {
        try ChaChaPoly.open(ChaChaPoly.SealedBox(combined: receipt), using: SymmetricKey(data: key),
                            authenticating: Data([4, command]) + transcript)
    }
}
