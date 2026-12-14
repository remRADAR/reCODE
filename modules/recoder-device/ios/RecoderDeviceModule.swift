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
      // CBCentralManager state is only meaningful once instantiated; M0.7 does not
      // instantiate it because no scan will be performed.
      return status(
        adapter,
        available: true,
        implemented: false,
        reason: "M0_7_NOT_IMPLEMENTED",
        detail: "CoreBluetooth is available on this platform. No GATT transport is implemented in M0.7, and no scan is started.",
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
