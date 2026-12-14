/**
 * M0.7 — Native adapter boundary.
 *
 * Every subsystem (Bluetooth, USB/ADB, Infrared, Browser) implements this
 * interface. The contract is deliberately narrow and total: no method throws, and
 * every method that cannot be honoured returns an explicit `AdapterResult` failure
 * with a machine-readable reason.
 *
 * This is the boundary that keeps privileged work out of JavaScript. A JS adapter
 * may orchestrate, validate and record — it may not claim a hardware operation it
 * did not hand to a native implementation.
 */
import type {
  AdapterId,
  AdapterResult,
  AdapterStatus,
  DeviceProfile,
  PermissionId,
  PermissionReport,
  PlatformId,
} from "../types";

export type DiscoveryOptions = {
  /** Hard bound on how long discovery may run. */
  timeoutMs: number;
  /** Optional filter; adapters must still report what they actually found. */
  connectionTypes?: DeviceProfile["connectionType"][];
};

export type ConnectOptions = {
  deviceId: string;
  /** Session that owns the connection; connections are session-scoped. */
  sessionId: string;
};

export type AdapterDiagnostics = {
  adapter: AdapterId;
  platform: PlatformId;
  available: boolean;
  implemented: boolean;
  /** Free-form, non-secret diagnostic counters. */
  counters: Record<string, number>;
  /** Human-readable notes for the Device Center diagnostics panel. */
  notes: string[];
};

export interface DeviceAdapter {
  readonly id: AdapterId;
  readonly platform: PlatformId;

  /** Probe the real platform. Must never assume availability. */
  status(): Promise<AdapterStatus>;

  /** Request the permissions this adapter needs. Returns the real platform result. */
  requestPermissions(permissions: PermissionId[]): Promise<AdapterResult<PermissionReport[]>>;

  /** Discover devices. Returns only devices actually observed. */
  discover(options: DiscoveryOptions): Promise<AdapterResult<DeviceProfile[]>>;

  /** Connect to a previously discovered device. */
  connect(options: ConnectOptions): Promise<AdapterResult<DeviceProfile>>;

  /** Disconnect. Idempotent. */
  disconnect(deviceId: string): Promise<AdapterResult<void>>;

  /** Diagnostics for the Device Center entry point. */
  diagnostics(): Promise<AdapterDiagnostics>;
}

/** Shared helper: build an "adapter not implemented in this build" status. */
export function notImplementedStatus(adapter: AdapterId, platform: PlatformId, detail: string): AdapterStatus {
  return {
    adapter,
    platform,
    available: false,
    implemented: false,
    reason: "M0_7_NOT_IMPLEMENTED",
    detail,
    permissions: [],
  };
}

/** Shared helper: build an "adapter unavailable on this platform" status. */
export function unsupportedPlatformStatus(adapter: AdapterId, platform: PlatformId, detail: string): AdapterStatus {
  return {
    adapter,
    platform,
    available: false,
    implemented: false,
    reason: "PLATFORM_UNSUPPORTED",
    detail,
    permissions: [],
  };
}
