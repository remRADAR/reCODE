/**
 * M0.7 — USB / ADB adapter boundary.
 *
 * ADB is deliberately not implemented here. The boundary exists so that a later
 * milestone can add it without touching the registry, the engine or the UI.
 *
 * Security note: this adapter never attempts to bypass Android debugging
 * authorization. A device that has not been authorized by the user on the device
 * itself is reported as `permission-denied`, never retried with a workaround.
 */
import type { AdapterId, AdapterResult, AdapterStatus, DeviceProfile, PermissionId, PermissionReport, PlatformId } from "../types";
import { adapterFail } from "../types";
import { callNative, currentPlatform, getNativeDeviceModule } from "./native-bridge";
import type { AdapterDiagnostics, ConnectOptions, DeviceAdapter, DiscoveryOptions } from "./types";

const USB_PERMISSIONS: PermissionId[] = ["android.permission.USB_PERMISSION"];

export class UsbAdbAdapter implements DeviceAdapter {
  readonly id: AdapterId = "usb-adb";
  readonly platform: PlatformId;

  constructor(platform: PlatformId = currentPlatform()) {
    this.platform = platform;
  }

  async status(): Promise<AdapterStatus> {
    if (this.platform === "ios") {
      return {
        adapter: this.id,
        platform: this.platform,
        available: false,
        implemented: false,
        reason: "PLATFORM_UNSUPPORTED",
        detail: "iOS does not expose a general-purpose USB host or ADB transport to third-party applications.",
        permissions: [],
      };
    }
    if (this.platform === "web") {
      return {
        adapter: this.id,
        platform: this.platform,
        available: false,
        implemented: false,
        reason: "PLATFORM_UNSUPPORTED",
        detail: "WebUSB is not part of M0.7 and cannot provide ADB authorization.",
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
        detail: "The RecoderDevice native module is not present in this build, so USB cannot be probed.",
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
    const requested = permissions.length > 0 ? permissions : USB_PERMISSIONS;
    return callNative(this.id, "permissions", (module) => module.requestPermissions({ adapter: this.id, permissions: requested }));
  }

  async discover(options: DiscoveryOptions): Promise<AdapterResult<DeviceProfile[]>> {
    if (this.platform === "ios" || this.platform === "web") {
      return adapterFail("PLATFORM_UNSUPPORTED", "USB_PLATFORM_UNSUPPORTED", "USB discovery is not available on this platform.");
    }
    return callNative(this.id, "discover", (module) => module.discover({ adapter: this.id, timeoutMs: options.timeoutMs }));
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
