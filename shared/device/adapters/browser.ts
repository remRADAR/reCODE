/**
 * M0.7 — Browser runtime adapter boundary.
 *
 * This is the boundary for the future browser extension host. M0.7 does not
 * implement that host: it defines the contract and reports the capability as
 * unavailable, so the Device Center never shows a browser target that does not
 * exist.
 *
 * The browser adapter is the one adapter that is legitimately available on the
 * web platform — but only as a *local* runtime, never as a remote device.
 */
import type { AdapterId, AdapterResult, AdapterStatus, DeviceProfile, PermissionId, PermissionReport, PlatformId } from "../types";
import { adapterFail } from "../types";
import { callNative, currentPlatform, getNativeDeviceModule } from "./native-bridge";
import type { AdapterDiagnostics, ConnectOptions, DeviceAdapter, DiscoveryOptions } from "./types";

export class BrowserAdapter implements DeviceAdapter {
  readonly id: AdapterId = "browser";
  readonly platform: PlatformId;

  constructor(platform: PlatformId = currentPlatform()) {
    this.platform = platform;
  }

  async status(): Promise<AdapterStatus> {
    // The browser runtime is a local execution surface, not a hardware transport.
    // M0.7 registers it as unimplemented on every platform so no UI can imply a
    // browser target exists before the extension host is built.
    return {
      adapter: this.id,
      platform: this.platform,
      available: false,
      implemented: false,
      reason: "M0_7_NOT_IMPLEMENTED",
      detail: "The browser extension host is scheduled for a later milestone. No browser target is registered in M0.7.",
      permissions: [],
    };
  }

  async requestPermissions(permissions: PermissionId[]): Promise<AdapterResult<PermissionReport[]>> {
    return adapterFail("M0_7_NOT_IMPLEMENTED", "BROWSER_NOT_IMPLEMENTED", "The browser adapter has no permission model in M0.7.");
  }

  async discover(options: DiscoveryOptions): Promise<AdapterResult<DeviceProfile[]>> {
    void options;
    return adapterFail("M0_7_NOT_IMPLEMENTED", "BROWSER_NOT_IMPLEMENTED", "The browser adapter cannot discover targets in M0.7.");
  }

  async connect(options: ConnectOptions): Promise<AdapterResult<DeviceProfile>> {
    void options;
    return adapterFail("M0_7_NOT_IMPLEMENTED", "BROWSER_NOT_IMPLEMENTED", "The browser adapter cannot connect in M0.7.");
  }

  async disconnect(deviceId: string): Promise<AdapterResult<void>> {
    void deviceId;
    return adapterFail("M0_7_NOT_IMPLEMENTED", "BROWSER_NOT_IMPLEMENTED", "The browser adapter has no connections in M0.7.");
  }

  async diagnostics(): Promise<AdapterDiagnostics> {
    const status = await this.status();
    const native = getNativeDeviceModule()
      ? await callNative(this.id, "diagnostics", (module) => module.getDiagnostics({ adapter: this.id }))
      : null;
    return {
      adapter: this.id,
      platform: this.platform,
      available: status.available,
      implemented: status.implemented,
      counters: native?.ok ? native.value.counters : {},
      notes: [status.detail],
    };
  }
}
