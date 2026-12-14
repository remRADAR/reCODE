/**
 * M0.7 — Native bridge for device adapters.
 *
 * The JavaScript adapters never touch platform APIs directly. They call the
 * `RecoderDevice` Expo module, which is implemented separately for Android
 * (Kotlin) and iOS (Swift). When that module is absent — Expo Go, web, or a build
 * without the native project — every call resolves to an explicit unsupported
 * result. There is no simulated success path anywhere in this file.
 */
import type { AdapterId, AdapterResult, AdapterStatus, DeviceProfile, PermissionId, PermissionReport, PlatformId } from "../types";
import { adapterFail } from "../types";

/** Shape of the native module. Mirrors `RecoderDeviceModule` on both platforms. */
export type NativeDeviceModule = {
  getAdapterStatus(input: { adapter: AdapterId }): Promise<AdapterStatus>;
  requestPermissions(input: { adapter: AdapterId; permissions: PermissionId[] }): Promise<PermissionReport[]>;
  discover(input: { adapter: AdapterId; timeoutMs: number }): Promise<DeviceProfile[]>;
  connect(input: { adapter: AdapterId; deviceId: string; sessionId: string }): Promise<DeviceProfile>;
  disconnect(input: { adapter: AdapterId; deviceId: string }): Promise<void>;
  getDiagnostics(input: { adapter: AdapterId }): Promise<{ counters: Record<string, number>; notes: string[] }>;
  /**
   * M0.7.1 — real GATT discovery.
   *
   * Returns the raw native observation, not a profile: the mapping from
   * observation to capability happens in `shared/device/gatt.ts`, where it is
   * testable without a device. Optional so a build that predates M0.7.1 still
   * satisfies the type — the adapter treats its absence as unsupported.
   */
  discoverGatt?(input: {
    adapter: AdapterId;
    timeoutMs: number;
    enumerateServices: boolean;
  }): Promise<unknown>;
  /**
   * M0.7.2 — execute one GATT operation.
   *
   * Returns the raw native outcome, not a command state: the mapping from
   * outcome to lifecycle state happens in `shared/device/gatt-command.ts`, where
   * it is testable without a radio. Optional so a build that predates M0.7.2
   * still satisfies the type — the adapter treats its absence as unsupported.
   */
  executeGatt?(input: {
    adapter: AdapterId;
    operation: string;
    address: string;
    serviceUuid: string;
    characteristicUuid: string;
    value: string | null;
    timeoutMs: number;
  }): Promise<unknown>;
};

let cached: NativeDeviceModule | null | undefined;

const isServerRender = typeof window === "undefined";

/**
 * Resolve the native device module, or null when it is unavailable.
 *
 * `requireNativeModule` is imported lazily so this module stays safe to evaluate
 * during static rendering, matching the pattern already used by
 * `lib/runtime/native.ts`.
 */
export function getNativeDeviceModule(): NativeDeviceModule | null {
  if (cached !== undefined) return cached;
  if (isServerRender) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require("expo-modules-core") as { requireNativeModule?: <T>(name: string) => T };
    if (typeof core.requireNativeModule !== "function") {
      cached = null;
      return null;
    }
    const candidate = core.requireNativeModule<NativeDeviceModule>("RecoderDevice");
    cached = typeof candidate?.getAdapterStatus === "function" ? candidate : null;
  } catch {
    cached = null;
  }
  return cached;
}

/** Test seam: inject a fake module, or `null` to simulate an absent native layer. */
export function setNativeDeviceModuleForTesting(module: NativeDeviceModule | null | undefined): void {
  cached = module;
}

export function currentPlatform(): PlatformId {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require("react-native") as { Platform?: { OS?: string } };
    const os = rn.Platform?.OS;
    if (os === "android" || os === "ios" || os === "web") return os;
  } catch {
    // Not running under React Native.
  }
  return "unknown";
}

/** Wrap a native call so a thrown error becomes an explicit failure, never a success. */
export async function callNative<T>(
  adapter: AdapterId,
  operation: string,
  invoke: (module: NativeDeviceModule) => Promise<T>,
): Promise<AdapterResult<T>> {
  const module = getNativeDeviceModule();
  if (!module) {
    return adapterFail(
      "ADAPTER_UNAVAILABLE",
      "NATIVE_MODULE_ABSENT",
      `The ${adapter} adapter requires the RecoderDevice native module, which is not present in this build.`,
    );
  }
  try {
    return { ok: true, value: await invoke(module) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return adapterFail("ADAPTER_UNAVAILABLE", `NATIVE_${operation.toUpperCase()}_FAILED`, message);
  }
}
