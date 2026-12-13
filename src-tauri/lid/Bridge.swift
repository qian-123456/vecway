import Foundation

@_cdecl("vecway_lid_request")
func vecwayLidRequest(
    _ input: UnsafePointer<UInt8>,
    _ count: Int,
    _ receive: VecwayLidResult,
    _ context: UnsafeMutableRawPointer?
) {
    do {
        let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: input), count: count, deallocator: .none)
        guard let request = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CocoaError(.coderInvalidValue)
        }
        let output = try JSONSerialization.data(withJSONObject: lidRequest(request))
        output.withUnsafeBytes { bytes in
            receive(true, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count, context)
        }
    } catch {
        let message = Array(error.localizedDescription.utf8)
        message.withUnsafeBufferPointer { receive(false, $0.baseAddress, $0.count, context) }
    }
}

@_cdecl("vecway_lid_watchdog")
func vecwayLidWatchdog(_ pid: Int32, _ ready: UnsafePointer<UInt8>, _ count: Int) {
    let secret = String(decoding: UnsafeBufferPointer(start: ready, count: count), as: UTF8.self)
    lidRunPowerWatchdog(["pid": Int(pid), "ready": secret])
}

func lidBluetoothKeys() -> [Data] {
    var keys: [Data] = []
    withUnsafeMutablePointer(to: &keys) { pointer in
        vecway_lid_copy_keys({ bytes, count, context in
            guard let bytes, let context else { return }
            let output = context.assumingMemoryBound(to: [Data].self)
            for offset in stride(from: 0, to: count, by: 32) {
                output.pointee.append(Data(bytes: bytes.advanced(by: offset), count: 32))
            }
        }, UnsafeMutableRawPointer(pointer))
    }
    return keys
}

func lidAgentsBusy() -> Bool {
    vecway_lid_agents_busy()
}

func lidNotify(_ note: String) {
    let bytes = Array(note.utf8)
    bytes.withUnsafeBufferPointer { vecway_lid_notify($0.baseAddress, $0.count) }
}

func lidEmitSessionActive(_ active: Bool) {
    vecway_lid_session_active(active)
}
