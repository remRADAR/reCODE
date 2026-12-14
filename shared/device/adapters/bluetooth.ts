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
  deviceIdFromAddress,
  sanitizeObservations,
  toDeviceProfiles,
  type GattDiscoveryResult,
} from "../gatt";
import {
  isWellFormedOutcome,
  type GattCommandOutcome,
  type GattOperation,
} from "../gatt-command";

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

  /**
   * M0.7.2 — transport addresses observed during discovery, keyed by the hashed
   * device id.
   *
   * The raw address is needed to address a characteristic, but it must not be
   * stored on the profile (it is a persistent hardware identifier). It is held
   * here, in memory, only for devices this adapter actually observed, and it is
   * never logged. A device id with no entry here cannot be executed against.
   */
  private readonly observedAddresses = new Map<string, string>();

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

    // Remember the transport address for every device actually observed, so a
    // later command can address it. Only accepted observations are recorded:
    // a payload that failed validation must not become addressable.
    for (const observation of accepted) {
      this.observedAddresses.set(deviceIdFromAddress(observation.address), observation.address);
    }

    return {
      ok: true,
      value: {
        profiles,
        rejected,
        elapsedMs: typeof result.elapsedMs === "number" ? result.elapsedMs : 0,
      },
    };
  }

  /**
   * M0.7.2 — execute one GATT operation against a discovered characteristic.
   *
   * The adapter does not decide whether the operation is legal: that is the
   * planner's job, and it is done against discovered evidence before this method
   * is reached. What this method guarantees is that a missing native capability
   * is an explicit unsupported result, and that a malformed native payload is a
   * failure rather than a success.
   *
   * The transport address is resolved from what this adapter actually observed.
   * A device id it never saw cannot be executed against, which prevents a
   * caller from inventing a target.
   */
  async executeGatt(input: {
    deviceId: string;
    operation: GattOperation;
    serviceUuid: string;
    characteristicUuid: string;
    value: string | null;
    timeoutMs?: number;
  }): Promise<AdapterResult<GattCommandOutcome>> {
    if (this.platform === "web") {
      return adapterFail(
        "PLATFORM_UNSUPPORTED",
        "BLUETOOTH_WEB_UNSUPPORTED",
        "GATT command execution is not available on the web runtime. Web Bluetooth is a later milestone.",
      );
    }

    const module = getNativeDeviceModule();
    if (!module) {
      return adapterFail(
        "ADAPTER_UNAVAILABLE",
        "NATIVE_MODULE_ABSENT",
        "The RecoderDevice native module is not present in this build, so no GATT operation can be executed.",
      );
    }
    if (typeof module.executeGatt !== "function") {
      return adapterFail(
        "M0_7_NOT_IMPLEMENTED",
        "GATT_EXECUTION_NOT_IN_MODULE",
        "This build's RecoderDevice module predates M0.7.2 and exposes no GATT execution entry point.",
      );
    }

    const address = this.observedAddresses.get(input.deviceId);
    if (!address) {
      return adapterFail(
        "ADAPTER_UNAVAILABLE",
        "DEVICE_NOT_OBSERVED",
        `Device "${input.deviceId}" was not observed by this adapter, so it has no transport address to address.`,
      );
    }

    let raw: unknown;
    try {
      raw = await module.executeGatt({
        adapter: this.id,
        operation: input.operation,
        address,
        serviceUuid: input.serviceUuid,
        characteristicUuid: input.characteristicUuid,
        value: input.value,
        timeoutMs: input.timeoutMs ?? 10_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return adapterFail("ADAPTER_UNAVAILABLE", "NATIVE_EXECUTEGATT_FAILED", message);
    }

    if (!isWellFormedOutcome(raw)) {
      return adapterFail(
        "ADAPTER_UNAVAILABLE",
        "MALFORMED_NATIVE_OUTCOME",
        "The native GATT execution call returned a payload that is not a command outcome.",
      );
    }

    return { ok: true, value: raw };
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
