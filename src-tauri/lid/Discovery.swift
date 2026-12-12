import Dispatch
import Foundation
import dnssd

private final class LidAdvertisement: @unchecked Sendable {
    static let shared = LidAdvertisement()

    private let queue = DispatchQueue(label: "dev.vecway.lid.bonjour")
    private var service: DNSServiceRef?
    private var port: UInt16 = 0

    func publish(_ port: UInt16) {
        queue.async {
            guard port != self.port else { return }
            if let service = self.service { DNSServiceRefDeallocate(service) }
            self.service = nil
            self.port = 0
            guard port != 0 else { return }

            var reference: DNSServiceRef?
            let result = DNSServiceRegister(
                &reference, 0, 0, "Vecway", "_vecway-lid._tcp", "local.",
                nil, port.bigEndian, 0, nil, nil, nil
            )
            if result == kDNSServiceErr_NoError {
                self.service = reference
                self.port = port
            } else {
                NSLog("[Vecway] Lid Bonjour registration failed: %d", result)
            }
        }
    }
}

/// The mobile server owns the lifetime; Bonjour does not open a second listener.
func lidAdvertise(_ port: Int) {
    guard let port = UInt16(exactly: port) else { return }
    LidAdvertisement.shared.publish(port)
}

@_cdecl("vecway_lid_advertise")
func vecwayLidAdvertise(_ port: Int32) {
    lidAdvertise(Int(port))
}
