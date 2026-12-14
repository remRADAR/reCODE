/**
 * M0.7 — Infrared adapter boundary.
 *
 * No IR database and no protocol encoder are implemented in M0.7. The boundary
 * exists so a later milestone can add a code database without changing the
 * registry, engine or UI contracts.
 *
 * Android exposes ConsumerIrManager on some devices; iOS exposes no public IR
 * transmit API at all. Both facts are reported honestly rather than papered over.
 */
import type { AdapterId, AdapterResult, AdapterStatus, DeviceProfile, PermissionId, PermissionReport, PlatformId } from "../types";
import { adapterFail } from "../types";
import { callNative, currentPlatform, getNativeDeviceModule } from "./native-bridge";
import type { AdapterDiagnostics, ConnectOptions, DeviceAdapter, DiscoveryOptions } from "./types";

export class InfraredAdapter implements DeviceAdapter {
  readonly id: AdapterId = "infrared";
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
        detail: "iOS provides no public API for transmitting infrared signals.",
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
        detail: "Browsers expose no infrared transmit capability.",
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
        detail: "The RecoderDevice native module is not present in this build, so the IR emitter cannot be probed.",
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
    // ConsumerIrManager requires no runtime permission; the call is still routed
    // through the native module so the result reflects the real platform.
    return callNative(this.id, "permissions", (module) => module.requestPermissions({ adapter: this.id, permissions }));
  }

  async discover(options: DiscoveryOptions): Promise<AdapterResult<DeviceProfile[]>> {
    if (this.platform !== "android") {
      return adapterFail("PLATFORM_UNSUPPORTED", "IR_PLATFORM_UNSUPPORTED", "Infrared discovery is only meaningful on Android hardware with an emitter.");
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
