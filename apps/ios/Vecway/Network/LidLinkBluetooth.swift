import CoreBluetooth
import CryptoKit
import Foundation

/// One BLE exchange owns one continuation and one serial delegate queue.
final class LidLinkBluetooth: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate, @unchecked Sendable {
    private typealias Wire = LidLinkWire
    private typealias Failure = LidLink.Failure

    private enum Phase {
        case connecting, discovering, subscribing
        case challenge(clientNonce: Data)
        case receipt(transcript: Data)
    }

    private final class Attempt {
        let peripheral: CBPeripheral
        var phase = Phase.connecting
        var input: CBCharacteristic?
        var output: CBCharacteristic?
        var frames = Wire.Frames()
        var pending: ArraySlice<Data> = []
        var writeInFlight = false
        var commandSent = false

        init(_ peripheral: CBPeripheral) { self.peripheral = peripheral }
    }

    private let queue = DispatchQueue(label: "dev.vecway.lid.ble.central")
    private let key: Data
    private let command: UInt8
    private var continuation: CheckedContinuation<[String: Any], Error>?
    private var manager: CBCentralManager?
    private var cancelled = false
    private var seen = Set<UUID>()
    private var discovered: [CBPeripheral] = []
    private var attempt: Attempt?

    init(key: Data, command: UInt8) {
        self.key = key
        self.command = command
        super.init()
    }

    func send() async throws -> [String: Any] {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    guard !self.cancelled else {
                        continuation.resume(throwing: CancellationError())
                        return
                    }
                    self.continuation = continuation
                    self.manager = CBCentralManager(delegate: self, queue: self.queue,
                                                    options: [CBCentralManagerOptionShowPowerAlertKey: false])
                    self.queue.asyncAfter(deadline: .now() + 14) { [weak self] in
                        guard let self, self.continuation != nil else { return }
                        if let attempt = self.attempt, case .receipt = attempt.phase { return }
                        self.finish(.failure(Failure.notNearby))
                    }
                }
            }
        } onCancel: {
            self.queue.async {
                self.cancelled = true
                self.finish(.failure(CancellationError()))
            }
        }
    }

    private func finish(_ result: Result<[String: Any], Error>) {
        guard let continuation else { return }
        self.continuation = nil
        manager?.stopScan()
        clearAttempt()
        manager = nil
        discovered.removeAll()
        continuation.resume(with: result)
    }

    private func clearAttempt() {
        if let attempt {
            attempt.peripheral.delegate = nil
            manager?.cancelPeripheralConnection(attempt.peripheral)
            self.attempt = nil
        }
    }

    private func next() {
        guard attempt == nil, !discovered.isEmpty, let manager else { return }
        let attempt = Attempt(discovered.removeFirst())
        self.attempt = attempt
        manager.connect(attempt.peripheral, options: nil)
        queue.asyncAfter(deadline: .now() + 4) { [weak self, weak attempt] in
            guard let self, let attempt, self.attempt === attempt else { return }
            if case .receipt = attempt.phase { return }
            self.candidateFailed(attempt)
        }
    }

    private func candidateFailed(_ attempt: Attempt) {
        guard self.attempt === attempt else { return }
        if case .receipt = attempt.phase {
            finish(.failure(attempt.commandSent ? Failure.outcomeUnknown : Failure.notNearby))
        } else {
            clearAttempt()
            next()
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard central === manager else { return }
        switch central.state {
        case .poweredOn: central.scanForPeripherals(withServices: [Wire.service], options: nil)
        case .unknown, .resetting: break
        default:
            finish(.failure(attempt?.commandSent == true ? Failure.outcomeUnknown : Failure.bluetoothUnavailable))
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard central === manager, seen.count < 24, seen.insert(peripheral.identifier).inserted else { return }
        discovered.append(peripheral)
        next()
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard central === manager, let attempt, attempt.peripheral === peripheral,
              case .connecting = attempt.phase else { return }
        attempt.phase = .discovering
        peripheral.delegate = self
        peripheral.discoverServices([Wire.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard central === manager, let attempt, attempt.peripheral === peripheral else { return }
        candidateFailed(attempt)
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        guard central === manager, let attempt, attempt.peripheral === peripheral else { return }
        candidateFailed(attempt)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let attempt, attempt.peripheral === peripheral else { return }
        guard error == nil, let service = peripheral.services?.first(where: { $0.uuid == Wire.service }) else {
            candidateFailed(attempt)
            return
        }
        peripheral.discoverCharacteristics([Wire.input, Wire.output], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard let attempt, attempt.peripheral === peripheral else { return }
        guard error == nil, let input = service.characteristics?.first(where: { $0.uuid == Wire.input }),
              let output = service.characteristics?.first(where: { $0.uuid == Wire.output }),
              input.properties.contains(.write), output.properties.contains(.notify) else {
            candidateFailed(attempt)
            return
        }
        attempt.input = input
        attempt.output = output
        attempt.phase = .subscribing
        peripheral.setNotifyValue(true, for: output)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard let attempt, attempt.peripheral === peripheral, characteristic === attempt.output,
              case .subscribing = attempt.phase else { return }
        guard error == nil, characteristic.isNotifying else {
            candidateFailed(attempt)
            return
        }
        let nonce = Data(ChaChaPoly.Nonce())
        attempt.phase = .challenge(clientNonce: nonce)
        enqueue(nonce + Wire.tag(1, nonce, key: key), attempt)
    }

    private func enqueue(_ message: Data, _ attempt: Attempt) {
        // A 20-byte ATT value fits even the default MTU without a queued long write.
        guard let packets = try? Wire.packets(message, mtu: 20) else {
            candidateFailed(attempt)
            return
        }
        attempt.pending = packets[...]
        writeNext(attempt)
    }

    private func writeNext(_ attempt: Attempt) {
        guard !attempt.writeInFlight, let input = attempt.input, let packet = attempt.pending.first else { return }
        attempt.pending.removeFirst()
        attempt.writeInFlight = true
        if case .receipt = attempt.phase, attempt.pending.isEmpty { attempt.commandSent = true }
        attempt.peripheral.writeValue(packet, for: input, type: .withResponse)
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let attempt, attempt.peripheral === peripheral, characteristic === attempt.input else { return }
        attempt.writeInFlight = false
        guard error == nil else {
            candidateFailed(attempt)
            return
        }
        writeNext(attempt)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let attempt, attempt.peripheral === peripheral, characteristic === attempt.output else { return }
        guard error == nil, let packet = characteristic.value else {
            candidateFailed(attempt)
            return
        }
        switch attempt.phase {
        case let .challenge(clientNonce):
            do {
                let size = Wire.nonceBytes + Wire.tagBytes
                guard let response = try attempt.frames.receive(packet, limit: size) else { return }
                let transcript = clientNonce + response.prefix(Wire.nonceBytes)
                guard response.count == size,
                      Wire.verify(Data(response.suffix(Wire.tagBytes)), 2, transcript, key: key) else {
                    candidateFailed(attempt)
                    return
                }
                attempt.phase = .receipt(transcript: transcript)
                manager?.stopScan()
                discovered.removeAll()
                let action = Data([command])
                enqueue(action + Wire.tag(3, transcript + action, key: key), attempt)
                queue.asyncAfter(deadline: .now() + 35) { [weak self, weak attempt] in
                    guard let self, let attempt, self.attempt === attempt else { return }
                    self.candidateFailed(attempt)
                }
            } catch {
                candidateFailed(attempt)
            }

        case let .receipt(transcript):
            do {
                guard let receipt = try attempt.frames.receive(packet, limit: Wire.maxMessage) else { return }
                let data = try Wire.open(receipt, transcript: transcript, command: command, key: key)
                guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    throw Failure.invalidReceipt
                }
                if let error = result["error"] as? String { throw Failure.refused(error) }
                guard result["active"] is Bool, result["closed"] is Bool, result["ticks"] is Int else {
                    throw Failure.invalidReceipt
                }
                finish(.success(result))
            } catch let failure as Failure {
                finish(.failure(failure))
            } catch {
                finish(.failure(Failure.invalidReceipt))
            }

        case .connecting, .discovering, .subscribing: break
        }
    }
}
