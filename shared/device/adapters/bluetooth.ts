/**
 * M0.7 — Bluetooth adapter boundary.
 *
 * M0.7 registers the boundary and the permission model. M0.7.1 adds a real GATT
 * discovery path: `discoverGatt` hands the scan to the native module and maps
 * the raw observation into the capability model in `shared/device/gatt.ts`.
 *
 * The invariant is unchanged: when the native module is absent, or the platform
 * cannot scan, the adapter returns an explicit unsupported result. No device is
 * ever fabricated, and a failed scan never looks like an empty one.
 */
import type { AdapterId, AdapterResult, AdapterStatus, DeviceProfile, PermissionId, PermissionReport, PlatformId } from "../types";
import { adapterFail } from "../types";
import { callNative, currentPlatform, getNativeDeviceModule } from "./native-bridge";
import type { AdapterDiagnostics, ConnectOptions, DeviceAdapter, DiscoveryOptions } from "./types";
import {
  sanitizeObservations,
  toDeviceProfiles,
  type GattDiscoveryResult,
} from "../gatt";

const BLUETOOTH_PERMISSIONS: PermissionId[] = [
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.BLUETOOTH_CONNECT",
];

/** Result of a GATT discovery run, including what the native layer rejected. */
export type GattDiscoveryOutcome = {
  profiles: DeviceProfile[];
  /** Observations the native layer returned that failed validation. */
  rejected: number;
  /** How long the scan actually ran. */
  elapsedMs: number;
};

export class BluetoothAdapter implements DeviceAdapter {
  readonly id: AdapterId = "bluetooth";
  readonly platform: PlatformId;

  constructor(platform: PlatformId = currentPlatform()) {
    this.platform = platform;
  }

  async status(): Promise<AdapterStatus> {
    if (this.platform === "web") {
      return {
        adapter: this.id,
        platform: this.platform,
        available: false,
        implemented: false,
        reason: "PLATFORM_UNSUPPORTED",
        detail: "Web Bluetooth is not part of M0.7. The browser adapter boundary exists, but no Bluetooth transport is wired to it.",
        permissions: [],
      };
    }
    if (!getNativeDeviceModule()) {
      return {
        adapter: this.id,
        platform: this.platform,
        available: false,
        implemented: false,
        reason: "ADAPTER_UNAVAILABLE",
        detail: "The RecoderDevice native module is not present in this build, so Bluetooth cannot be probed.",
        permissions: [],
      };
    }
    const result = await callNative(this.id, "status", (module) => module.getAdapterStatus({ adapter: this.id }));
    if (!result.ok) {
      return {
        adapter: this.id,
        platform: this.platform,
        available: false,
        implemented: false,
        reason: result.reason,
        detail: result.message,
        permissions: [],
      };
    }
    return result.value;
  }

  async requestPermissions(permissions: PermissionId[]): Promise<AdapterResult<PermissionReport[]>> {
    const requested = permissions.length > 0 ? permissions : BLUETOOTH_PERMISSIONS;
    return callNative(this.id, "permissions", (module) => module.requestPermissions({ adapter: this.id, permissions: requested }));
  }

  async discover(options: DiscoveryOptions): Promise<AdapterResult<DeviceProfile[]>> {
    if (this.platform === "web") {
      return adapterFail("PLATFORM_UNSUPPORTED", "BLUETOOTH_WEB_UNSUPPORTED", "Bluetooth discovery is not available on the web runtime in M0.7.");
    }
    return callNative(this.id, "discover", (module) => module.discover({ adapter: this.id, timeoutMs: options.timeoutMs }));
  }

  /**
   * M0.7.1 — real GATT discovery.
   *
   * Runs a native scan, optionally enumerates services, and maps what was
   * actually observed into device profiles. Every failure mode is distinct:
   *
   *   - no native module            → ADAPTER_UNAVAILABLE
   *   - module predates M0.7.1      → M0_7_NOT_IMPLEMENTED
   *   - web runtime                 → PLATFORM_UNSUPPORTED
   *   - permission denied           → PERMISSION_DENIED
   *   - adapter off                 → ADAPTER_UNAVAILABLE
   *   - native reported failure     → ADAPTER_UNAVAILABLE
   *
   * A successful scan that found nothing returns `ok: true` with an empty
   * array — that is a real, honest "no devices nearby", and it is the only
   * case that may be presented as such.
   */
  async discoverGatt(options: {
    timeoutMs: number;
    enumerateServices?: boolean;
  }): Promise<AdapterResult<GattDiscoveryOutcome>> {
    if (this.platform === "web") {
      return adapterFail(
        "PLATFORM_UNSUPPORTED",
        "BLUETOOTH_WEB_UNSUPPORTED",
        "GATT discovery is not available on the web runtime. Web Bluetooth is a later milestone.",
      );
    }

    const module = getNativeDeviceModule();
    if (!module) {
      return adapterFail(
        "ADAPTER_UNAVAILABLE",
        "NATIVE_MODULE_ABSENT",
        "The RecoderDevice native module is not present in this build, so GATT discovery cannot run.",
      );
    }
    if (typeof module.discoverGatt !== "function") {
      return adapterFail(
        "M0_7_NOT_IMPLEMENTED",
        "GATT_DISCOVERY_NOT_IN_MODULE",
        "This build's RecoderDevice module predates M0.7.1 and exposes no GATT discovery entry point.",
      );
    }

    let raw: unknown;
    try {
      raw = await module.discoverGatt({
        adapter: this.id,
        timeoutMs: options.timeoutMs,
        enumerateServices: options.enumerateServices ?? true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return adapterFail("ADAPTER_UNAVAILABLE", "NATIVE_DISCOVERGATT_FAILED", message);
    }

    const result = raw as Partial<GattDiscoveryResult> | null;
    if (!result || typeof result !== "object" || typeof result.status !== "string") {
      return adapterFail(
        "ADAPTER_UNAVAILABLE",
        "MALFORMED_NATIVE_RESULT",
        "The native GATT discovery call returned a payload that is not a discovery result.",
      );
    }

    switch (result.status) {
      case "ok":
        break;
      case "permission-denied":
        return adapterFail(
          "PERMISSION_DENIED",
          "GATT_PERMISSION_DENIED",
          result.detail || "Bluetooth scan permission was not granted.",
        );
      case "bluetooth-off":
        return adapterFail(
          "ADAPTER_UNAVAILABLE",
          "GATT_BLUETOOTH_OFF",
          result.detail || "Bluetooth is turned off on this device.",
        );
      case "unsupported":
        return adapterFail(
          "PLATFORM_UNSUPPORTED",
          "GATT_UNSUPPORTED",
          result.detail || "This platform cannot perform GATT discovery.",
        );
      case "failed":
      default:
        return adapterFail(
          "ADAPTER_UNAVAILABLE",
          "GATT_DISCOVERY_FAILED",
          result.detail || "The native GATT scan failed.",
        );
    }

    const { accepted, rejected } = sanitizeObservations(result.devices);
    const profiles = toDeviceProfiles(
      { status: "ok", detail: result.detail ?? "", devices: accepted, elapsedMs: result.elapsedMs ?? 0 },
      { platform: this.platform },
    );

    return {
      ok: true,
      value: {
        profiles,
        rejected,
        elapsedMs: typeof result.elapsedMs === "number" ? result.elapsedMs : 0,
      },
    };
  }

  async connect(options: ConnectOptions): Promise<AdapterResult<DeviceProfile>> {
    return callNative(this.id, "connect", (module) => module.connect({ adapter: this.id, deviceId: options.deviceId, sessionId: options.sessionId }));
  }

  async disconnect(deviceId: string): Promise<AdapterResult<void>> {
    return callNative(this.id, "disconnect", (module) => module.disconnect({ adapter: this.id, deviceId }));
  }

  async diagnostics(): Promise<AdapterDiagnostics> {
    const status = await this.status();
    const native = await callNative(this.id, "diagnostics", (module) => module.getDiagnostics({ adapter: this.id }));
    return {
      adapter: this.id,
      platform: this.platform,
      available: status.available,
      implemented: status.implemented,
      counters: native.ok ? native.value.counters : {},
      notes: [status.detail, ...(native.ok ? native.value.notes : [])],
    };
  }
}
