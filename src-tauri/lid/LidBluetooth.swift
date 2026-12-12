import CoreBluetooth
import CryptoKit
import Foundation

// Both Swift targets compile this wire format independently. Every message is
// framed as [sequence, final, payload...] and starts at sequence zero.
private enum LidBluetoothWire {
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

    // Tags bind roles so neither a greeting nor a proof can be reflected as a command.
    static func tag(_ role: UInt8, _ transcript: Data, key: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data([role]) + transcript, using: SymmetricKey(data: key)))
    }

    static func verify(_ proof: Data, _ role: UInt8, _ transcript: Data, key: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: Data([role]) + transcript,
                                              using: SymmetricKey(data: key))
    }

    static func seal(_ receipt: Data, transcript: Data, command: UInt8, key: Data) throws -> Data {
        try ChaChaPoly.seal(receipt, using: SymmetricKey(data: key),
                           authenticating: Data([4, command]) + transcript).combined
    }

}

/// A nearby central may request only the mobile rescue action set, using a live
/// native pairing key. GATT state and potentially slow rescue work use different queues.
final class LidBluetooth: NSObject, CBPeripheralManagerDelegate {
    private typealias Wire = LidBluetoothWire

    private enum Phase {
        case hello
        case command(key: Data, transcript: Data)
        case working
        case sending(key: Data)
    }

    private final class Client {
        let central: CBCentral
        var phase = Phase.hello
        var frames = Wire.Frames()
        var packets = ArraySlice<Data>()

        init(_ central: CBCentral) { self.central = central }
    }

    private let queue = DispatchQueue(label: "dev.vecway.lid.ble.peripheral")
    private let work = DispatchQueue(label: "dev.vecway.lid.ble.actions")
    private let readyLock = NSLock()
    private var advertising = false
    private var enabled = false
    private var manager: CBPeripheralManager?
    private var output: CBMutableCharacteristic?
    private var clients: [UUID: Client] = [:]
    private var workInFlight = false
    private let handle: ([String: Any]) -> [String: Any]

    init(handle: @escaping ([String: Any]) -> [String: Any]) {
        self.handle = handle
        super.init()
    }

    var ready: Bool {
        readyLock.lock()
        defer { readyLock.unlock() }
        return advertising
    }

    func enable(_ on: Bool) {
        queue.async { [weak self] in
            guard let self, self.enabled != on else { return }
            self.enabled = on
            if on {
                self.manager = CBPeripheralManager(delegate: self, queue: self.queue,
                                                   options: [CBPeripheralManagerOptionShowPowerAlertKey: false])
            } else {
                self.setReady(false)
                self.manager?.stopAdvertising()
                self.manager?.removeAllServices()
                self.manager = nil
                self.output = nil
                self.clients.removeAll()
            }
        }
    }

    private func setReady(_ value: Bool) {
        readyLock.lock()
        advertising = value
        readyLock.unlock()
    }

    func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        guard peripheral === manager else { return }
        setReady(false)
        output = nil
        clients.removeAll()
        guard peripheral.state == .poweredOn else { return }
        peripheral.removeAllServices()
        let input = CBMutableCharacteristic(type: Wire.input, properties: .write, value: nil, permissions: .writeable)
        let output = CBMutableCharacteristic(type: Wire.output, properties: .notify, value: nil, permissions: [])
        let service = CBMutableService(type: Wire.service, primary: true)
        service.characteristics = [input, output]
        self.output = output
        peripheral.add(service)
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
        guard peripheral === manager, service.uuid == Wire.service, error == nil else { return }
        // Only a service UUID is advertised, never identifiers, credentials, or state.
        peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [Wire.service]])
    }

    func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) {
        guard peripheral === manager else { return }
        setReady(error == nil && peripheral.isAdvertising)
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral,
                           didSubscribeTo characteristic: CBCharacteristic) {
        guard peripheral === manager, characteristic.uuid == Wire.output, clients.count < 12 else { return }
        let client = Client(central)
        clients[central.identifier] = client
        queue.asyncAfter(deadline: .now() + 8) { [weak self, weak client] in
            guard let self, let client, self.clients[client.central.identifier] === client else { return }
            switch client.phase {
            case .working, .sending: break
            case .hello, .command: self.clients.removeValue(forKey: client.central.identifier)
            }
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral,
                           didUnsubscribeFrom characteristic: CBCharacteristic) {
        guard peripheral === manager, characteristic.uuid == Wire.output else { return }
        clients.removeValue(forKey: central.identifier)
    }

    private func expireReceipt(_ client: Client) {
        queue.asyncAfter(deadline: .now() + 35) { [weak self, weak client] in
            guard let self, let client, self.clients[client.central.identifier] === client else { return }
            self.clients.removeValue(forKey: client.central.identifier)
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        guard let request = requests.first else { return }
        guard peripheral === manager, requests.count == 1, request.characteristic.uuid == Wire.input,
              request.offset == 0, let value = request.value,
              let client = clients[request.central.identifier] else {
            peripheral.respond(to: request, withResult: .writeNotPermitted)
            return
        }
        let limit: Int
        switch client.phase {
        case .hello: limit = Wire.nonceBytes + Wire.tagBytes
        case .command: limit = 1 + Wire.tagBytes
        case .working, .sending:
            peripheral.respond(to: request, withResult: .writeNotPermitted)
            return
        }
        do {
            guard let message = try client.frames.receive(value, limit: limit) else {
                peripheral.respond(to: request, withResult: .success)
                return
            }
            guard message.count == limit else { throw Wire.Invalid.packet }
            process(message, client: client, request: request, peripheral: peripheral)
        } catch {
            clients.removeValue(forKey: request.central.identifier)
            peripheral.respond(to: request, withResult: .invalidAttributeValueLength)
        }
    }

    private func process(_ message: Data, client: Client, request: CBATTRequest, peripheral: CBPeripheralManager) {
        switch client.phase {
        case .hello:
            let clientNonce = Data(message.prefix(Wire.nonceBytes))
            let proof = Data(message.suffix(Wire.tagBytes))
            guard let key = lidBluetoothKeys().first(where: { Wire.verify(proof, 1, clientNonce, key: $0) }) else {
                reject(client, request, peripheral)
                return
            }
            let serverNonce = Data(ChaChaPoly.Nonce())
            let transcript = clientNonce + serverNonce
            let challenge = serverNonce + Wire.tag(2, transcript, key: key)
            guard let packets = try? Wire.packets(challenge, mtu: client.central.maximumUpdateValueLength) else {
                reject(client, request, peripheral)
                return
            }
            client.phase = .command(key: key, transcript: transcript)
            client.packets = packets[...]
            peripheral.respond(to: request, withResult: .success)
            flush(client, key: key)

        case let .command(key, transcript):
            let command = message[message.startIndex]
            guard client.packets.isEmpty, Wire.actions.indices.contains(Int(command)),
                  Wire.verify(Data(message.dropFirst()), 3, transcript + Data([command]), key: key) else {
                reject(client, request, peripheral)
                return
            }
            // Consume the challenge before executing, so retries cannot repeat a command.
            client.phase = .working
            peripheral.respond(to: request, withResult: .success)
            expireReceipt(client)
            if workInFlight {
                send(["error": "另一项合盖救援操作正在执行"], client: client, key: key,
                     transcript: transcript, command: command)
                return
            }
            workInFlight = true
            work.async { [weak self, weak client] in
                guard let self else { return }
                let authorized: () -> Bool = { [weak self, weak client] in
                    guard let self, let client else { return false }
                    let connected = self.queue.sync { self.clients[client.central.identifier] === client }
                    return connected && lidBluetoothKeys().contains(key)
                }
                let result = self.handle(["action": Wire.actions[Int(command)], "_ble": true,
                                          "_bleAuthorized": authorized])
                self.queue.async { [weak self, weak client] in
                    guard let self else { return }
                    self.workInFlight = false
                    guard let client, self.clients[client.central.identifier] === client else { return }
                    self.send(result, client: client, key: key, transcript: transcript, command: command)
                }
            }

        case .working, .sending:
            peripheral.respond(to: request, withResult: .writeNotPermitted)
        }
    }

    private func reject(_ client: Client, _ request: CBATTRequest, _ peripheral: CBPeripheralManager) {
        clients.removeValue(forKey: client.central.identifier)
        peripheral.respond(to: request, withResult: .insufficientAuthorization)
    }

    private func send(_ result: [String: Any], client: Client, key: Data, transcript: Data, command: UInt8) {
        let keys = ["active", "closed", "battery", "drill", "ticks", "ssid", "note", "lastBle", "lastLan",
                    "online", "bluetoothReady", "networkNote"]
        let response: [String: Any]
        if let error = result["error"] as? String {
            response = ["error": boundedText(error)]
        } else {
            var snapshot: [String: Any] = [:]
            for name in keys { snapshot[name] = result[name] }
            snapshot["recoveryPending"] = result["recoveryPending"] as? Bool ?? false
            for name in ["note", "networkNote"] {
                if let text = snapshot[name] as? String { snapshot[name] = boundedText(text) }
            }
            response = snapshot
        }
        guard let data = try? JSONSerialization.data(withJSONObject: response),
              let encrypted = try? Wire.seal(data, transcript: transcript, command: command, key: key),
              let packets = try? Wire.packets(encrypted, mtu: client.central.maximumUpdateValueLength) else {
            clients.removeValue(forKey: client.central.identifier)
            return
        }
        client.phase = .sending(key: key)
        client.packets = packets[...]
        flush(client, key: key)
    }

    private func boundedText(_ text: String) -> String {
        String(decoding: text.utf8.prefix(384), as: UTF8.self)
    }

    private func flush(_ client: Client, key: Data) {
        guard !client.packets.isEmpty, let manager, let output else { return }
        guard lidBluetoothKeys().contains(key) else {
            clients.removeValue(forKey: client.central.identifier)
            return
        }
        while let next = client.packets.first {
            guard manager.updateValue(next, for: output, onSubscribedCentrals: [client.central]) else { return }
            client.packets.removeFirst()
        }
        if case .sending = client.phase { clients.removeValue(forKey: client.central.identifier) }
    }

    func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
        guard peripheral === manager else { return }
        for client in Array(clients.values) where !client.packets.isEmpty {
            switch client.phase {
            case let .command(key, _), let .sending(key): flush(client, key: key)
            case .hello, .working: break
            }
        }
    }
}
