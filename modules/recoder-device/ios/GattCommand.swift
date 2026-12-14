import CoreBluetooth
import Foundation

/**
 * M0.7.2 — iOS GATT command execution.
 *
 * Executes read, write and subscribe against a characteristic that M0.7.1
 * already discovered. Every value returned is what CoreBluetooth reported;
 * nothing is synthesised.
 *
 * Security posture:
 *  - The operation only starts after `CBManager.authorization` is checked. A
 *    denied or restricted authorization returns `permission-denied`, never a
 *    silent no-op.
 *  - The operation is bounded by the caller's timeout and the peripheral is
 *    always disconnected, so a peripheral that never answers cannot leak a
 *    connection.
 *  - No pairing, no bonding, no characteristic write beyond what was requested.
 *  - The peripheral identifier is used only to open the connection; it is never
 *    logged.
 *  - A call that returns without CoreBluetooth acknowledging the operation is
 *    reported as `acknowledged = false`, which the JS layer turns into a
 *    failure. There is no path here that reports success without evidence.
 */
final class GattCommand: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {

  struct Outcome {
    let status: String
    let detail: String
    let value: String?
    let acknowledged: Bool
    let evidence: String?
    let elapsedMs: Int
  }

  private var central: CBCentralManager?
  private var peripheral: CBPeripheral?
  private var pending: ((Outcome) -> Void)?
  private var startedAt = Date()
  private var timeoutMs: Int = 10_000
  private var finished = false
  private var deadline: DispatchWorkItem?

  private var operation = "read"
  private var serviceUuid: CBUUID?
  private var characteristicUuid: CBUUID?
  private var writeValue: Data?

  /// Run one operation and call `completion` exactly once.
  func execute(
    operation: String,
    address: String,
    serviceUuid: String,
    characteristicUuid: String,
    value: String?,
    timeoutMs: Int,
    completion: @escaping (Outcome) -> Void
  ) {
    self.startedAt = Date()
    self.timeoutMs = max(1_000, min(timeoutMs, 30_000))
    self.operation = operation
    self.serviceUuid = CBUUID(string: serviceUuid)
    self.characteristicUuid = CBUUID(string: characteristicUuid)
    self.writeValue = value.flatMap { Data(base64Encoded: $0) }
    self.pending = completion
    self.finished = false

    // Authorization is checked before the manager is created, so a denied app
    // never instantiates a central and never triggers the system prompt.
    switch CBManager.authorization {
    case .denied, .restricted:
      finish(status: "permission-denied", detail: "Bluetooth authorization was denied or is restricted for this app.")
      return
    case .notDetermined, .allowedAlways:
      break
    @unknown default:
      break
    }

    if Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") == nil {
      finish(status: "unsupported", detail: "NSBluetoothAlwaysUsageDescription is missing from Info.plist, so CoreBluetooth cannot be used.")
      return
    }

    // A write with an unparseable payload is refused before any radio work.
    if operation == "write" && writeValue == nil {
      finish(status: "failed", detail: "The write value is not valid base64.")
      return
    }

    guard let identifier = UUID(uuidString: address) else {
      finish(status: "failed", detail: "The peripheral identifier is not a valid UUID.")
      return
    }

    central = CBCentralManager(delegate: self, queue: nil, options: [CBCentralManagerOptionShowPowerAlertKey: false])
    self.pendingIdentifier = identifier

    let work = DispatchWorkItem { [weak self] in
      self?.finish(status: "failed", detail: "The operation did not complete within the timeout.")
    }
    deadline = work
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(self.timeoutMs), execute: work)
  }

  private var pendingIdentifier: UUID?

  // MARK: - CBCentralManagerDelegate

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    switch central.state {
    case .poweredOn:
      guard let identifier = pendingIdentifier else {
        finish(status: "failed", detail: "No peripheral identifier was supplied.")
        return
      }
      let known = central.retrievePeripherals(withIdentifiers: [identifier])
      guard let target = known.first else {
        // CoreBluetooth only returns peripherals it has seen. A device that is
        // not retrievable cannot be addressed, and that is not a success.
        finish(status: "connection-lost", detail: "The peripheral is no longer known to CoreBluetooth.")
        return
      }
      peripheral = target
      target.delegate = self
      central.connect(target, options: nil)
    case .unauthorized:
      finish(status: "permission-denied", detail: "CoreBluetooth reports the app is not authorized.")
    case .poweredOff:
      finish(status: "connection-lost", detail: "Bluetooth is turned off.")
    case .unsupported:
      finish(status: "unsupported", detail: "This device does not support Bluetooth LE.")
    case .resetting, .unknown:
      break
    @unknown default:
      break
    }
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    peripheral.discoverServices(serviceUuid.map { [$0] })
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    finish(status: "connection-lost", detail: "The peripheral could not be connected: \(error?.localizedDescription ?? "unknown error").")
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    // Only a disconnect that arrives before the operation settled is a failure.
    if !finished {
      finish(status: "connection-lost", detail: "The peripheral disconnected before the operation completed.")
    }
  }

  // MARK: - CBPeripheralDelegate

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard error == nil, let services = peripheral.services else {
      finish(status: "failed", detail: "Service discovery failed: \(error?.localizedDescription ?? "unknown error").")
      return
    }
    guard let wanted = serviceUuid, let service = services.first(where: { $0.uuid == wanted }) else {
      finish(status: "unsupported", detail: "The service was not present on the connected peripheral.")
      return
    }
    peripheral.discoverCharacteristics(characteristicUuid.map { [$0] }, for: service)
  }

  func peripheral(
    _ peripheral: CBPeripheral,
    didDiscoverCharacteristicsFor service: CBService,
    error: Error?
  ) {
    guard error == nil, let characteristics = service.characteristics else {
      finish(status: "failed", detail: "Characteristic discovery failed: \(error?.localizedDescription ?? "unknown error").")
      return
    }
    guard let wanted = characteristicUuid, let characteristic = characteristics.first(where: { $0.uuid == wanted }) else {
      finish(status: "unsupported", detail: "The characteristic was not present in the service.")
      return
    }

    // Second, independent gate: the characteristic's own properties must permit
    // the operation, regardless of what the JS planner decided.
    switch operation {
    case "read":
      guard characteristic.properties.contains(.read) else {
        finish(status: "unsupported", detail: "The characteristic does not report the read property.")
        return
      }
      peripheral.readValue(for: characteristic)
    case "write":
      let writable = characteristic.properties.contains(.write)
        || characteristic.properties.contains(.writeWithoutResponse)
        || characteristic.properties.contains(.authenticatedSignedWrites)
      guard writable else {
        finish(status: "unsupported", detail: "The characteristic does not report a write property.")
        return
      }
      guard let data = writeValue else {
        finish(status: "failed", detail: "The write value is not valid base64.")
        return
      }
      let type: CBCharacteristicWriteType = characteristic.properties.contains(.write) ? .withResponse : .withoutResponse
      peripheral.writeValue(data, for: characteristic, type: type)
    case "subscribe", "unsubscribe":
      let notifiable = characteristic.properties.contains(.notify) || characteristic.properties.contains(.indicate)
      guard notifiable else {
        finish(status: "unsupported", detail: "The characteristic does not report notify or indicate.")
        return
      }
      peripheral.setNotifyValue(operation == "subscribe", for: characteristic)
    default:
      finish(status: "unsupported", detail: "Unknown GATT operation '\(operation)'.")
    }
  }

  func peripheral(
    _ peripheral: CBPeripheral,
    didUpdateValueFor characteristic: CBCharacteristic,
    error: Error?
  ) {
    guard operation == "read" else { return }
    if let error {
      finish(status: "failed", detail: "The read failed: \(error.localizedDescription).")
      return
    }
    guard let data = characteristic.value else {
      // Acknowledged but empty: there is no value to show, so this is not a
      // verified read.
      finish(status: "failed", detail: "The read returned no value.")
      return
    }
    finish(
      status: "ok",
      detail: "Read \(data.count) byte(s) from the characteristic.",
      value: data.base64EncodedString(),
      acknowledged: true,
      evidence: "gatt-read:\(characteristic.uuid.uuidString.lowercased())@\(Int(Date().timeIntervalSince1970 * 1000))"
    )
  }

  func peripheral(
    _ peripheral: CBPeripheral,
    didWriteValueFor characteristic: CBCharacteristic,
    error: Error?
  ) {
    guard operation == "write" else { return }
    if let error {
      finish(status: "failed", detail: "The write failed: \(error.localizedDescription).")
      return
    }
    finish(
      status: "ok",
      detail: "The peripheral acknowledged the write.",
      acknowledged: true,
      evidence: "gatt-write:\(characteristic.uuid.uuidString.lowercased())@\(Int(Date().timeIntervalSince1970 * 1000))"
    )
  }

  func peripheral(
    _ peripheral: CBPeripheral,
    didUpdateNotificationStateFor characteristic: CBCharacteristic,
    error: Error?
  ) {
    guard operation == "subscribe" || operation == "unsubscribe" else { return }
    if let error {
      finish(status: "failed", detail: "Changing the notification state failed: \(error.localizedDescription).")
      return
    }
    finish(
      status: "ok",
      detail: "The peripheral acknowledged the subscription change.",
      acknowledged: true,
      evidence: "gatt-subscribe:\(characteristic.uuid.uuidString.lowercased())@\(Int(Date().timeIntervalSince1970 * 1000))"
    )
  }

  // MARK: - Completion

  private func finish(
    status: String,
    detail: String,
    value: String? = nil,
    acknowledged: Bool = false,
    evidence: String? = nil
  ) {
    if finished { return }
    finished = true
    deadline?.cancel()
    deadline = nil

    if let peripheral, peripheral.state != .disconnected {
      central?.cancelPeripheralConnection(peripheral)
    }

    let elapsed = Int(Date().timeIntervalSince(startedAt) * 1000)
    let outcome = Outcome(
      status: status,
      detail: detail,
      value: value,
      acknowledged: acknowledged,
      evidence: evidence,
      elapsedMs: elapsed
    )

    let completion = pending
    pending = nil
    central?.delegate = nil
    central = nil
    completion?(outcome)
  }
}
