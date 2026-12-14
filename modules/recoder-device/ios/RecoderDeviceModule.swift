import CoreBluetooth
import ExpoModulesCore
import Foundation

/**
 * M0.7 — RecoderDevice native adapter boundary (iOS).
 *
 * Mirrors the Android module: it reports what the platform actually exposes and
 * implements no protocol. `implemented` is false for every adapter, so the
 * JavaScript layer returns an explicit unsupported result rather than a simulated
 * success.
 *
 * Security posture:
 *  - No Bluetooth scan is started here. Starting a scan without a user-visible
 *    reason would be a privacy violation, and M0.7 has no transport to feed.
 *  - No device identifiers are logged.
 *  - iOS exposes no public infrared transmit API; that is reported, not faked.
 */
public final class RecoderDeviceModule: Module {
  /// Retains the in-flight GATT scan. CoreBluetooth holds its delegate weakly,
  /// so without this the discovery object would be deallocated mid-scan and the
  /// promise would never resolve.
  private var activeDiscovery: GattDiscovery?
  /// Retains the in-flight GATT command for the same reason.
  private var activeCommand: GattCommand?

  public func definition() -> ModuleDefinition {
    Name("RecoderDevice")

    AsyncFunction("getAdapterStatus") { (input: [String: Any]) -> [String: Any] in
      let adapter = input["adapter"] as? String ?? "unknown"
      return self.adapterStatus(adapter)
    }

    AsyncFunction("requestPermissions") { (input: [String: Any]) -> [[String: Any]] in
      let permissions = input["permissions"] as? [String] ?? []
      return permissions.map { self.permissionReport($0) }
    }

    AsyncFunction("discover") { (input: [String: Any]) -> [[String: Any]] in
      // No protocol implementation exists in M0.7.
      return []
    }

    /**
     * M0.7.1 — real GATT discovery.
     *
     * Delegates to `GattDiscovery`, which runs a real CoreBluetooth scan and
     * service enumeration. The result is the raw observation payload; the
     * capability mapping happens in `shared/device/gatt.ts`.
     *
     * The promise is resolved from the CoreBluetooth delegate callbacks, so the
     * JS caller gets the result only once the scan has actually ended.
     */
    AsyncFunction("discoverGatt") { (input: [String: Any], promise: Promise) in
      let timeoutMs = (input["timeoutMs"] as? NSNumber)?.intValue ?? 8_000
      let enumerateServices = (input["enumerateServices"] as? Bool) ?? true

      // Held for the lifetime of the scan; CoreBluetooth delegates are weak.
      let discovery = GattDiscovery()
      self.activeDiscovery = discovery

      discovery.discover(timeoutMs: timeoutMs, enumerateServices: enumerateServices) { result in
        self.activeDiscovery = nil
        promise.resolve([
          "status": result.status,
          "detail": result.detail,
          "devices": result.devices,
          "elapsedMs": result.elapsedMs,
        ])
      }
    }

    /**
     * M0.7.2 — execute one GATT operation.
     *
     * Delegates to `GattCommand`, which performs a real read, write or
     * subscription against a characteristic M0.7.1 discovered. The result is the
     * raw outcome payload; the mapping onto the command lifecycle happens in
     * `shared/device/gatt-command.ts`.
     *
     * The promise is resolved from the CoreBluetooth delegate callbacks, so the
     * JS caller gets the result only once the operation has actually settled.
     */
    AsyncFunction("executeGatt") { (input: [String: Any], promise: Promise) in
      let operation = input["operation"] as? String ?? "read"
      let address = input["address"] as? String ?? ""
      let serviceUuid = input["serviceUuid"] as? String ?? ""
      let characteristicUuid = input["characteristicUuid"] as? String ?? ""
      let value = input["value"] as? String
      let timeoutMs = (input["timeoutMs"] as? NSNumber)?.intValue ?? 10_000

      // Held for the lifetime of the operation; CoreBluetooth delegates are weak.
      let command = GattCommand()
      self.activeCommand = command

      command.execute(
        operation: operation,
        address: address,
        serviceUuid: serviceUuid,
        characteristicUuid: characteristicUuid,
        value: value,
        timeoutMs: timeoutMs
      ) { outcome in
        self.activeCommand = nil
        promise.resolve([
          "status": outcome.status,
          "detail": outcome.detail,
          "value": outcome.value ?? NSNull(),
          "acknowledged": outcome.acknowledged,
          "evidence": outcome.evidence ?? NSNull(),
          "elapsedMs": outcome.elapsedMs,
        ])
      }
    }

    AsyncFunction("connect") { (input: [String: Any]) -> [String: Any] in
      throw NSError(
        domain: "RecoderDevice",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "No device adapter is implemented in M0.7."]
      )
    }

    AsyncFunction("disconnect") { (input: [String: Any]) -> Void in
      // Idempotent no-op: there is nothing to disconnect in M0.7.
    }

    AsyncFunction("getDiagnostics") { (input: [String: Any]) -> [String: Any] in
      let adapter = input["adapter"] as? String ?? "unknown"
      return [
        "counters": [
          "discoverCalls": 0,
          "connectCalls": 0,
          "protocolFrames": 0,
        ],
        "notes": [
          "Adapter '\(adapter)' is registered as a boundary only; no protocol is implemented in M0.7.",
          "iOS \(ProcessInfo.processInfo.operatingSystemVersionString).",
        ],
      ]
    }
  }

  private func adapterStatus(_ adapter: String) -> [String: Any] {
    switch adapter {
    case "bluetooth":
      // M0.7.1 implements GATT discovery. Command execution (read, write,
      // subscribe) is still unimplemented, which the catalogue enforces
      // independently.
      return status(
        adapter,
        available: true,
        implemented: true,
        reason: nil,
        detail: "CoreBluetooth is available. GATT discovery is implemented; GATT command execution is not.",
        permissions: [
          permissionReport("ios.bluetooth.always"),
        ]
      )
    case "usb-adb":
      return status(
        adapter,
        available: false,
        implemented: false,
        reason: "PLATFORM_UNSUPPORTED",
        detail: "iOS does not expose a general-purpose USB host or ADB transport to third-party applications."
      )
    case "infrared":
      return status(
        adapter,
        available: false,
        implemented: false,
        reason: "PLATFORM_UNSUPPORTED",
        detail: "iOS provides no public API for transmitting infrared signals."
      )
    case "browser":
      return status(
        adapter,
        available: false,
        implemented: false,
        reason: "M0_7_NOT_IMPLEMENTED",
        detail: "The browser extension host is scheduled for a later milestone."
      )
    default:
      return status(
        adapter,
        available: false,
        implemented: false,
        reason: "ADAPTER_UNAVAILABLE",
        detail: "Unknown adapter '\(adapter)'."
      )
    }
  }

  private func permissionReport(_ permission: String) -> [String: Any] {
    // M0.7 does not prompt. Reporting `undetermined` is accurate: the app has not
    // asked, and the platform has not answered.
    return [
      "id": permission,
      "status": "undetermined",
    ]
  }

  private func status(
    _ adapter: String,
    available: Bool,
    implemented: Bool,
    reason: String?,
    detail: String,
    permissions: [[String: Any]] = []
  ) -> [String: Any] {
    return [
      "adapter": adapter,
      "platform": "ios",
      "available": available,
      "implemented": implemented,
      "reason": reason ?? "",
      "detail": detail,
      "permissions": permissions,
    ]
  }
}
