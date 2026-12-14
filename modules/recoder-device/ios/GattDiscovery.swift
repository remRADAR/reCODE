import CoreBluetooth
import Foundation

/**
 * M0.7.1 — iOS GATT discovery.
 *
 * A real CoreBluetooth central scan with optional service enumeration. Every
 * value returned is what CoreBluetooth reported; nothing is synthesised.
 *
 * Security posture:
 *  - The scan only starts after `CBManager.authorization` is checked. A denied
 *    or restricted authorization returns `permission-denied`, never an empty
 *    list.
 *  - `NSBluetoothAlwaysUsageDescription` must be present in Info.plist; without
 *    it iOS terminates the app on first use, so the module reports
 *    `unsupported` rather than crashing.
 *  - The peripheral identifier is returned only so the JS layer can hash it into
 *    a stable device id. It is never logged.
 *  - No pairing, no bonding, no characteristic write. Discovery is read-only.
 *  - The scan is bounded by the caller's timeout and is always stopped.
 */
final class GattDiscovery: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {

  private var central: CBCentralManager?
  private var pending: ((GattDiscoveryResult) -> Void)?
  private var startedAt = Date()
  private var timeoutMs: Int = 8_000
  private var enumerateServices = true

  /// Discovered peripherals, keyed by identifier so repeated advertisements
  /// collapse into one device.
  private var found: [UUID: CBPeripheral] = [:]
  private var rssi: [UUID: Int] = [:]
  private var connectable: [UUID: Bool] = [:]
  private var advertisedName: [UUID: String] = [:]

  /// Services per peripheral, filled in by the delegate callbacks.
  private var services: [UUID: [GattServicePayload]] = [:]
  private var pendingServiceDiscovery: Set<UUID> = []

  private var finished = false
  private var deadline: DispatchWorkItem?

  struct GattDiscoveryResult {
    let status: String
    let detail: String
    let devices: [[String: Any]]
    let elapsedMs: Int
  }

  struct GattServicePayload {
    let uuid: String
    let primary: Bool
    let characteristics: [[String: Any]]
  }

  /// Run a scan and call `completion` exactly once.
  func discover(timeoutMs: Int, enumerateServices: Bool, completion: @escaping (GattDiscoveryResult) -> Void) {
    self.startedAt = Date()
    self.timeoutMs = max(500, min(timeoutMs, 60_000))
    self.enumerateServices = enumerateServices
    self.pending = completion
    self.finished = false
    self.found.removeAll()
    self.rssi.removeAll()
    self.connectable.removeAll()
    self.advertisedName.removeAll()
    self.services.removeAll()
    self.pendingServiceDiscovery.removeAll()

    // Authorization is checked before the manager is created, so a denied app
    // never instantiates a central and never triggers the system prompt.
    switch CBManager.authorization {
    case .denied, .restricted:
      finish(status: "permission-denied", detail: "Bluetooth authorization was denied or is restricted for this app.")
      return
    case .notDetermined:
      // Creating the manager triggers the prompt; the scan starts in
      // centralManagerDidUpdateState once the user answers.
      break
    case .allowedAlways:
      break
    @unknown default:
      break
    }

    // A missing usage description is a build error, not a runtime condition we
    // can recover from. Report it instead of letting iOS terminate the process.
    if Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") == nil {
      finish(status: "unsupported", detail: "NSBluetoothAlwaysUsageDescription is missing from Info.plist, so CoreBluetooth cannot be used.")
      return
    }

    central = CBCentralManager(delegate: self, queue: nil, options: [CBCentralManagerOptionShowPowerAlertKey: false])

    let work = DispatchWorkItem { [weak self] in
      self?.stopAndFinish()
    }
    deadline = work
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(self.timeoutMs), execute: work)
  }

  // MARK: - CBCentralManagerDelegate

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    switch central.state {
    case .poweredOn:
      central.scanForPeripherals(
        withServices: nil,
        options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
      )
    case .unauthorized:
      finish(status: "permission-denied", detail: "CoreBluetooth reports the app is not authorized.")
    case .poweredOff:
      finish(status: "bluetooth-off", detail: "Bluetooth is turned off.")
    case .unsupported:
      finish(status: "unsupported", detail: "This device does not support Bluetooth LE.")
    case .resetting, .unknown:
      // Transient; the deadline will end the scan if it never settles.
      break
    @unknown default:
      break
    }
  }

  func centralManager(
    _ central: CBCentralManager,
    didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any],
    rssi RSSI: NSNumber
  ) {
    let id = peripheral.identifier
    found[id] = peripheral
    rssi[id] = RSSI.intValue
    connectable[id] = (advertisementData[CBAdvertisementDataIsConnectable] as? Bool) ?? true
    if let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String {
      advertisedName[id] = name
    } else if let name = peripheral.name {
      advertisedName[id] = name
    }

    // Enumerate services by connecting. CoreBluetooth has no scan-only way to
    // read the GATT table, so this is the only honest path to capabilities.
    if enumerateServices && peripheral.state == .disconnected {
      pendingServiceDiscovery.insert(id)
      central.connect(peripheral, options: nil)
    }
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    peripheral.delegate = self
    peripheral.discoverServices(nil)
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    // The device stays in the result with no services: it was really seen, but
    // its capabilities could not be read. That is the truth.
    pendingServiceDiscovery.remove(peripheral.identifier)
    maybeFinish()
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    pendingServiceDiscovery.remove(peripheral.identifier)
    maybeFinish()
  }

  // MARK: - CBPeripheralDelegate

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard error == nil, let discovered = peripheral.services else {
      pendingServiceDiscovery.remove(peripheral.identifier)
      maybeFinish()
      return
    }
    if discovered.isEmpty {
      services[peripheral.identifier] = []
      pendingServiceDiscovery.remove(peripheral.identifier)
      maybeFinish()
      return
    }
    for service in discovered {
      peripheral.discoverCharacteristics(nil, for: service)
    }
  }

  func peripheral(
    _ peripheral: CBPeripheral,
    didDiscoverCharacteristicsFor service: CBService,
    error: Error?
  ) {
    let characteristics = (service.characteristics ?? []).map { characteristic -> [String: Any] in
      [
        "uuid": characteristic.uuid.uuidString.lowercased(),
        "properties": Self.propertyNames(characteristic.properties),
        "description": NSNull(),
      ]
    }

    var list = services[peripheral.identifier] ?? []
    list.append(
      GattServicePayload(
        uuid: service.uuid.uuidString.lowercased(),
        primary: service.isPrimary,
        characteristics: characteristics
      )
    )
    services[peripheral.identifier] = list

    // All services for this peripheral have reported once the count matches.
    let expected = peripheral.services?.count ?? 0
    if list.count >= expected {
      pendingServiceDiscovery.remove(peripheral.identifier)
      central?.cancelPeripheralConnection(peripheral)
      maybeFinish()
    }
  }

  /// Translate `CBCharacteristicProperties` into the shared contract's names.
  private static func propertyNames(_ properties: CBCharacteristicProperties) -> [String] {
    var names: [String] = []
    if properties.contains(.read) { names.append("read") }
    if properties.contains(.write) { names.append("write") }
    if properties.contains(.writeWithoutResponse) { names.append("write-no-response") }
    if properties.contains(.notify) { names.append("notify") }
    if properties.contains(.indicate) { names.append("indicate") }
    if properties.contains(.broadcast) { names.append("broadcast") }
    if properties.contains(.authenticatedSignedWrites) { names.append("authenticated-signed-writes") }
    if properties.contains(.extendedProperties) { names.append("extended-properties") }
    return names
  }

  // MARK: - Completion

  /// Finish only when every peripheral that was connected has answered.
  private func maybeFinish() {
    if pendingServiceDiscovery.isEmpty {
      stopAndFinish()
    }
  }

  private func stopAndFinish() {
    if finished { return }
    central?.stopScan()
    // Disconnect anything still connected so the radio is released.
    for (id, peripheral) in found where peripheral.state != .disconnected {
      if pendingServiceDiscovery.contains(id) {
        central?.cancelPeripheralConnection(peripheral)
      }
    }
    finish(status: "ok", detail: "Scan completed.")
  }

  private func finish(status: String, detail: String) {
    if finished { return }
    finished = true
    deadline?.cancel()
    deadline = nil

    let devices: [[String: Any]] = found.map { id, peripheral in
      let serviceList = services[id] ?? []
      return [
        "address": id.uuidString.lowercased(),
        "name": advertisedName[id] ?? peripheral.name ?? NSNull(),
        "rssi": rssi[id] ?? NSNull(),
        "connectable": connectable[id] ?? true,
        "services": serviceList.map { service in
          [
            "uuid": service.uuid,
            "primary": service.primary,
            "characteristics": service.characteristics,
          ] as [String: Any]
        },
        "observedAt": Int(Date().timeIntervalSince1970 * 1000),
      ] as [String: Any]
    }

    let elapsed = Int(Date().timeIntervalSince(startedAt) * 1000)
    let result = GattDiscoveryResult(
      status: status,
      detail: detail,
      // A non-ok status must never carry devices: a failed scan is not a
      // partial success.
      devices: status == "ok" ? devices : [],
      elapsedMs: elapsed
    )

    let completion = pending
    pending = nil
    central?.delegate = nil
    central = nil
    completion?(result)
  }
}
