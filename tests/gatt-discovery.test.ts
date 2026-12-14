/**
 * M0.7.1 — Bluetooth GATT discovery regression suite.
 *
 * Exercises the discovery path end to end without a radio: the native layer is
 * replaced by an injected fake, and everything above it — validation, capability
 * derivation, registry admission, command gating — is the real code.
 *
 * The tests that matter most are the negative ones. A discovery path is only
 * trustworthy if a failed scan, a denied permission and an absent native module
 * are all distinguishable from "found nothing", and if a device with no readable
 * characteristic acquires no capability.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BluetoothAdapter,
  DeviceRegistry,
  DeviceService,
  capabilityForProperty,
  categoryFromServices,
  deviceIdFromAddress,
  isWellFormedObservation,
  normalizeUuid,
  sanitizeObservations,
  toDeviceProfile,
  toDeviceProfiles,
  type GattObservation,
  type GattService,
} from "../shared/device";
import {
  setNativeDeviceModuleForTesting,
  type NativeDeviceModule,
} from "../shared/device/adapters/native-bridge";
import type { CommandDefinition } from "../shared/device/command";

const NOW = 1_700_000_000_000;

/** Bluetooth SIG assigned UUIDs used by the fixtures. */
const HEART_RATE_SERVICE = "0000180d-0000-1000-8000-00805f9b34fb";
const HEART_RATE_MEASUREMENT = "00002a37-0000-1000-8000-00805f9b34fb";
const BATTERY_SERVICE = "0000180f-0000-1000-8000-00805f9b34fb";
const BATTERY_LEVEL = "00002a19-0000-1000-8000-00805f9b34fb";
const DEVICE_INFO_SERVICE = "0000180a-0000-1000-8000-00805f9b34fb";
const FIRMWARE_REVISION = "00002a26-0000-1000-8000-00805f9b34fb";

function service(overrides: Partial<GattService> = {}): GattService {
  return {
    uuid: HEART_RATE_SERVICE,
    primary: true,
    characteristics: [
      { uuid: HEART_RATE_MEASUREMENT, properties: ["read", "notify"] },
    ],
    ...overrides,
  };
}

function observation(overrides: Partial<GattObservation> = {}): GattObservation {
  return {
    address: "AA:BB:CC:DD:EE:01",
    name: "Polar H10",
    rssi: -55,
    connectable: true,
    services: [service()],
    observedAt: NOW,
    ...overrides,
  };
}

/** A native module whose GATT entry point returns whatever the test supplies. */
function nativeModule(discoverGatt: NativeDeviceModule["discoverGatt"]): NativeDeviceModule {
  return {
    getAdapterStatus: async () => ({
      adapter: "bluetooth",
      platform: "android",
      available: true,
      implemented: true,
      reason: null,
      detail: "test",
      permissions: [],
    }),
    requestPermissions: async () => [],
    discover: async () => [],
    connect: async () => {
      throw new Error("not used");
    },
    disconnect: async () => undefined,
    getDiagnostics: async () => ({ counters: {}, notes: [] }),
    discoverGatt,
  };
}

beforeEach(() => {
  setNativeDeviceModuleForTesting(undefined);
});

describe("GATT — device identity", () => {
  it("derives a stable id from a transport address", () => {
    expect(deviceIdFromAddress("AA:BB:CC:DD:EE:01")).toBe(deviceIdFromAddress("AA:BB:CC:DD:EE:01"));
  });

  it("is case- and whitespace-insensitive so one device is one id", () => {
    expect(deviceIdFromAddress("aa:bb:cc:dd:ee:01")).toBe(deviceIdFromAddress("  AA:BB:CC:DD:EE:01  "));
  });

  it("does not expose the raw address in the id", () => {
    const id = deviceIdFromAddress("AA:BB:CC:DD:EE:01");
    expect(id).not.toContain("aa:bb");
    expect(id).toMatch(/^bt-[0-9a-f]{16}$/);
  });

  it("gives different addresses different ids", () => {
    expect(deviceIdFromAddress("AA:BB:CC:DD:EE:01")).not.toBe(deviceIdFromAddress("AA:BB:CC:DD:EE:02"));
  });
});

describe("GATT — UUID normalization", () => {
  it("expands a 16-bit short UUID to the Bluetooth base UUID", () => {
    expect(normalizeUuid("180D")).toBe(HEART_RATE_SERVICE);
  });

  it("expands a 32-bit UUID to the Bluetooth base UUID", () => {
    expect(normalizeUuid("0000180d")).toBe(HEART_RATE_SERVICE);
  });

  it("lowercases a full 128-bit UUID", () => {
    expect(normalizeUuid("0000180D-0000-1000-8000-00805F9B34FB")).toBe(HEART_RATE_SERVICE);
  });

  it("leaves a non-standard UUID alone apart from case", () => {
    expect(normalizeUuid("ABCDEF01-2345-6789-ABCD-EF0123456789")).toBe("abcdef01-2345-6789-abcd-ef0123456789");
  });
});

describe("GATT — property to capability mapping", () => {
  it("maps read to a read capability", () => {
    expect(capabilityForProperty("read")?.id).toBe("bluetooth.gatt.read");
  });

  it("maps both write variants to the same write capability", () => {
    expect(capabilityForProperty("write")?.id).toBe("bluetooth.gatt.write");
    expect(capabilityForProperty("write-no-response")?.id).toBe("bluetooth.gatt.write");
    expect(capabilityForProperty("authenticated-signed-writes")?.id).toBe("bluetooth.gatt.write");
  });

  it("maps notify and indicate to a subscribe capability", () => {
    expect(capabilityForProperty("notify")?.id).toBe("bluetooth.gatt.subscribe");
    expect(capabilityForProperty("indicate")?.id).toBe("bluetooth.gatt.subscribe");
  });

  it("maps descriptive-only properties to nothing", () => {
    // These are flags, not operations. Inventing a capability for them would be
    // exactly the fabrication the milestone forbids.
    expect(capabilityForProperty("broadcast")).toBeNull();
    expect(capabilityForProperty("extended-properties")).toBeNull();
  });
});

describe("GATT — category inference", () => {
  it("classifies a heart-rate device as a wearable", () => {
    expect(categoryFromServices([service()])).toBe("wearable");
  });

  it("classifies an A2DP device as audio", () => {
    expect(categoryFromServices([service({ uuid: "0000110b-0000-1000-8000-00805f9b34fb" })])).toBe("audio");
  });

  it("classifies a HID device as a peripheral", () => {
    expect(categoryFromServices([service({ uuid: "00001812-0000-1000-8000-00805f9b34fb" })])).toBe("peripheral");
  });

  it("leaves an unrecognised device unknown rather than guessing", () => {
    expect(categoryFromServices([service({ uuid: "12345678-1234-1234-1234-123456789abc" })])).toBe("unknown");
  });

  it("leaves a device with no services unknown", () => {
    expect(categoryFromServices([])).toBe("unknown");
  });
});

describe("GATT — observation to device profile", () => {
  it("derives capabilities only from characteristics that were actually reported", () => {
    const profile = toDeviceProfile(observation(), { platform: "android" });
    const ids = profile.capabilities.map((capability) => capability.id).sort();
    expect(ids).toEqual(["bluetooth.gatt.read", "bluetooth.gatt.subscribe"]);
  });

  it("records the originating UUID as capability evidence", () => {
    const profile = toDeviceProfile(observation(), { platform: "android" });
    const read = profile.capabilities.find((capability) => capability.id === "bluetooth.gatt.read");
    expect(read?.provenance).toBe("protocol-discovered");
    expect(read?.evidence.source).toBe("protocol");
    expect(read?.evidence.reference).toContain(HEART_RATE_MEASUREMENT);
  });

  it("gives a device with no services no capabilities at all", () => {
    const profile = toDeviceProfile(observation({ services: [] }), { platform: "android" });
    expect(profile.capabilities).toEqual([]);
    expect(profile.services).toEqual([]);
    expect(profile.protocols).toEqual([]);
  });

  it("marks a service-enumerated device verified and an advertisement-only one unverified", () => {
    expect(toDeviceProfile(observation(), { platform: "android" }).verification).toBe("verified");
    expect(toDeviceProfile(observation({ services: [] }), { platform: "android" }).verification).toBe("unverified");
  });

  it("does not invent a capability for a characteristic with no usable property", () => {
    const profile = toDeviceProfile(
      observation({
        services: [
          service({
            characteristics: [{ uuid: FIRMWARE_REVISION, properties: ["broadcast"] }],
          }),
        ],
      }),
      { platform: "android" },
    );
    expect(profile.capabilities).toEqual([]);
  });

  it("deduplicates a capability justified by several characteristics", () => {
    const profile = toDeviceProfile(
      observation({
        services: [
          service({
            characteristics: [
              { uuid: HEART_RATE_MEASUREMENT, properties: ["read"] },
              { uuid: BATTERY_LEVEL, properties: ["read"] },
            ],
          }),
        ],
      }),
      { platform: "android" },
    );
    expect(profile.capabilities.filter((capability) => capability.id === "bluetooth.gatt.read")).toHaveLength(1);
  });

  it("normalizes service and characteristic UUIDs into the profile", () => {
    const profile = toDeviceProfile(
      observation({ services: [service({ uuid: "180D", characteristics: [{ uuid: "2A37", properties: ["read"] }] })] }),
      { platform: "android" },
    );
    expect(profile.services[0].id).toBe(HEART_RATE_SERVICE);
    expect(profile.services[0].characteristics).toEqual([HEART_RATE_MEASUREMENT]);
  });

  it("carries the platform and adapter through", () => {
    const profile = toDeviceProfile(observation(), { platform: "ios" });
    expect(profile.platform).toBe("ios");
    expect(profile.adapter).toBe("bluetooth");
    expect(profile.connectionType).toBe("bluetooth-le");
  });

  it("records the observation time as the last discovery time", () => {
    expect(toDeviceProfile(observation(), { platform: "android" }).lastDiscoveredAt).toBe(NOW);
  });

  it("keeps a null name when the platform reported none", () => {
    expect(toDeviceProfile(observation({ name: null }), { platform: "android" }).name).toBeNull();
  });
});

describe("GATT — native result to profiles", () => {
  it("maps an ok result to profiles", () => {
    const profiles = toDeviceProfiles(
      { status: "ok", detail: "", devices: [observation()], elapsedMs: 10 },
      { platform: "android" },
    );
    expect(profiles).toHaveLength(1);
  });

  it("returns nothing for a permission-denied result", () => {
    const profiles = toDeviceProfiles(
      { status: "permission-denied", detail: "denied", devices: [observation()], elapsedMs: 10 },
      { platform: "android" },
    );
    expect(profiles).toEqual([]);
  });

  it("returns nothing for a failed result even when devices are present", () => {
    // A failed scan must never be presented as a partial success.
    const profiles = toDeviceProfiles(
      { status: "failed", detail: "radio error", devices: [observation()], elapsedMs: 10 },
      { platform: "android" },
    );
    expect(profiles).toEqual([]);
  });

  it("returns nothing for a bluetooth-off result", () => {
    expect(
      toDeviceProfiles({ status: "bluetooth-off", detail: "", devices: [], elapsedMs: 1 }, { platform: "android" }),
    ).toEqual([]);
  });

  it("returns an empty array for an ok result with no devices", () => {
    expect(
      toDeviceProfiles({ status: "ok", detail: "", devices: [], elapsedMs: 1 }, { platform: "android" }),
    ).toEqual([]);
  });
});

describe("GATT — native payload validation", () => {
  it("accepts a well-formed observation", () => {
    expect(isWellFormedObservation(observation())).toBe(true);
  });

  it("rejects a non-object", () => {
    expect(isWellFormedObservation(null)).toBe(false);
    expect(isWellFormedObservation("device")).toBe(false);
    expect(isWellFormedObservation(42)).toBe(false);
  });

  it("rejects an observation with no address", () => {
    expect(isWellFormedObservation({ ...observation(), address: "" })).toBe(false);
  });

  it("rejects an over-long address", () => {
    expect(isWellFormedObservation({ ...observation(), address: "a".repeat(129) })).toBe(false);
  });

  it("rejects a non-numeric timestamp", () => {
    expect(isWellFormedObservation({ ...observation(), observedAt: "now" })).toBe(false);
  });

  it("rejects a service with no uuid", () => {
    expect(isWellFormedObservation({ ...observation(), services: [{ primary: true, characteristics: [] }] })).toBe(false);
  });

  it("rejects a characteristic with no uuid", () => {
    expect(
      isWellFormedObservation({
        ...observation(),
        services: [{ uuid: HEART_RATE_SERVICE, primary: true, characteristics: [{ properties: ["read"] }] }],
      }),
    ).toBe(false);
  });

  it("drops malformed observations and counts them", () => {
    const { accepted, rejected } = sanitizeObservations([observation(), { address: "" }, null, observation({ address: "AA:BB:CC:DD:EE:02" })]);
    expect(accepted).toHaveLength(2);
    expect(rejected).toBe(2);
  });

  it("treats a non-array payload as empty rather than throwing", () => {
    expect(sanitizeObservations("nope")).toEqual({ accepted: [], rejected: 0 });
    expect(sanitizeObservations(undefined)).toEqual({ accepted: [], rejected: 0 });
  });
});

describe("GATT — adapter discovery, failure modes", () => {
  it("reports ADAPTER_UNAVAILABLE when no native module is present", async () => {
    setNativeDeviceModuleForTesting(null);
    const adapter = new BluetoothAdapter("android");
    const result = await adapter.discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("ADAPTER_UNAVAILABLE");
      expect(result.code).toBe("NATIVE_MODULE_ABSENT");
    }
  });

  it("reports M0_7_NOT_IMPLEMENTED when the module predates M0.7.1", async () => {
    const legacy = nativeModule(undefined);
    delete (legacy as { discoverGatt?: unknown }).discoverGatt;
    setNativeDeviceModuleForTesting(legacy);
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("M0_7_NOT_IMPLEMENTED");
      expect(result.code).toBe("GATT_DISCOVERY_NOT_IN_MODULE");
    }
  });

  it("reports PLATFORM_UNSUPPORTED on the web runtime", async () => {
    setNativeDeviceModuleForTesting(nativeModule(async () => ({ status: "ok", detail: "", devices: [], elapsedMs: 0 })));
    const result = await new BluetoothAdapter("web").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("PLATFORM_UNSUPPORTED");
  });

  it("reports PERMISSION_DENIED when the platform refused the scan", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "permission-denied", detail: "scan not granted", devices: [], elapsedMs: 5 })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("PERMISSION_DENIED");
      expect(result.message).toBe("scan not granted");
    }
  });

  it("reports ADAPTER_UNAVAILABLE when Bluetooth is off", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "bluetooth-off", detail: "radio off", devices: [], elapsedMs: 5 })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("ADAPTER_UNAVAILABLE");
      expect(result.code).toBe("GATT_BLUETOOTH_OFF");
    }
  });

  it("reports PLATFORM_UNSUPPORTED when the platform cannot scan", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "unsupported", detail: "no LE radio", devices: [], elapsedMs: 5 })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("PLATFORM_UNSUPPORTED");
  });

  it("reports ADAPTER_UNAVAILABLE when the native scan failed", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "failed", detail: "adapter busy", devices: [], elapsedMs: 5 })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("GATT_DISCOVERY_FAILED");
  });

  it("reports a malformed native payload instead of trusting it", async () => {
    setNativeDeviceModuleForTesting(nativeModule(async () => "not a result"));
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("MALFORMED_NATIVE_RESULT");
  });

  it("reports a thrown native error as a failure, never a success", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => {
        throw new Error("bridge exploded");
      }),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("NATIVE_DISCOVERGATT_FAILED");
      expect(result.message).toBe("bridge exploded");
    }
  });
});

describe("GATT — adapter discovery, success path", () => {
  it("returns profiles for devices the native layer observed", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "ok", detail: "done", devices: [observation()], elapsedMs: 42 })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.profiles).toHaveLength(1);
      expect(result.value.profiles[0].capabilities.map((capability) => capability.id)).toContain("bluetooth.gatt.read");
      expect(result.value.elapsedMs).toBe(42);
    }
  });

  it("returns ok with an empty list when the scan genuinely found nothing", async () => {
    setNativeDeviceModuleForTesting(nativeModule(async () => ({ status: "ok", detail: "done", devices: [], elapsedMs: 8 })));
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.profiles).toEqual([]);
  });

  it("drops malformed observations and reports how many were rejected", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({
        status: "ok",
        detail: "done",
        devices: [observation(), { address: "" }, { nonsense: true }],
        elapsedMs: 9,
      })),
    );
    const result = await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.profiles).toHaveLength(1);
      expect(result.value.rejected).toBe(2);
    }
  });

  it("passes the timeout and enumeration flag through to the native layer", async () => {
    const spy = vi.fn(async () => ({ status: "ok", detail: "", devices: [], elapsedMs: 1 }));
    setNativeDeviceModuleForTesting(nativeModule(spy));
    await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 2_500, enumerateServices: false });
    expect(spy).toHaveBeenCalledWith({ adapter: "bluetooth", timeoutMs: 2_500, enumerateServices: false });
  });

  it("defaults enumeration to on when the caller does not say", async () => {
    const spy = vi.fn(async () => ({ status: "ok", detail: "", devices: [], elapsedMs: 1 }));
    setNativeDeviceModuleForTesting(nativeModule(spy));
    await new BluetoothAdapter("android").discoverGatt({ timeoutMs: 1_000 });
    expect(spy).toHaveBeenCalledWith({ adapter: "bluetooth", timeoutMs: 1_000, enumerateServices: true });
  });
});

describe("GATT — discovered devices enter the registry", () => {
  it("registers a discovered device and its capabilities", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "ok", detail: "", devices: [observation()], elapsedMs: 5 })),
    );
    const adapter = new BluetoothAdapter("android");
    const result = await adapter.discoverGatt({ timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const registry = new DeviceRegistry();
    const outcome = registry.register(result.value.profiles[0]);
    expect(outcome.ok).toBe(true);
    expect(registry.hasCapability(result.value.profiles[0].deviceId, "bluetooth.gatt.read")).toBe(true);
  });

  it("detects the same device discovered twice as a duplicate", async () => {
    setNativeDeviceModuleForTesting(
      nativeModule(async () => ({ status: "ok", detail: "", devices: [observation()], elapsedMs: 5 })),
    );
    const adapter = new BluetoothAdapter("android");
    const first = await adapter.discoverGatt({ timeoutMs: 1_000 });
    const second = await adapter.discoverGatt({ timeoutMs: 1_000 });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const registry = new DeviceRegistry();
    expect(registry.register(first.value.profiles[0]).ok).toBe(true);
    // Same address, different deviceId would be a duplicate; the same id merges.
    const merged = registry.register(second.value.profiles[0]);
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.merged).toBe(true);
    expect(registry.size).toBe(1);
  });

  it("rejects a second device that claims the same transport reference", async () => {
    const registry = new DeviceRegistry();
    const a = toDeviceProfile(observation(), { platform: "android" });
    const b = { ...toDeviceProfile(observation(), { platform: "android" }), deviceId: "different-id" };
    expect(registry.register(a).ok).toBe(true);
    const outcome = registry.register(b);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe("DUPLICATE_DEVICE");
  });

  it("keeps two genuinely different devices separate", async () => {
    const registry = new DeviceRegistry();
    registry.register(toDeviceProfile(observation(), { platform: "android" }));
    registry.register(toDeviceProfile(observation({ address: "AA:BB:CC:DD:EE:02" }), { platform: "android" }));
    expect(registry.size).toBe(2);
  });
});

describe("GATT — discovered capability gates command execution", () => {
  const readCommand: CommandDefinition = {
    commandId: "bluetooth.gatt.read",
    label: "Read GATT characteristic",
    adapter: "bluetooth",
    protocol: "bluetooth.gatt",
    requiredCapabilities: ["bluetooth.gatt.read"],
    requiredPermissions: [
      {
        id: "android.permission.BLUETOOTH_CONNECT",
        rationale: "Required to exchange data with a Bluetooth device.",
        required: true,
        platform: "android",
      },
    ],
    argumentSchema: [
      { name: "serviceId", type: "string", required: true, maxLength: 64 },
      { name: "characteristicId", type: "string", required: true, maxLength: 64 },
    ],
    destructive: false,
    requiresConfirmation: false,
    implemented: true,
  };

  it("refuses the command when the device has no discovered read capability", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    // A device discovered with no services: real, but it exposes nothing.
    service.registry.register(toDeviceProfile(observation({ services: [] }), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");

    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    expect(dispatched.ok).toBe(false);
    expect(dispatched.execution.state).toBe("unsupported");
    expect(dispatched.execution.error?.code).toBe("CAPABILITY_MISSING");
  });

  it("refuses the command when the permission was not granted", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    // Permission left undetermined.

    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    expect(dispatched.ok).toBe(false);
    expect(dispatched.execution.state).toBe("permission-denied");
  });

  it("accepts the command once capability and permission are both real", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");

    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    expect(dispatched.ok).toBe(true);
    // Accepted is not verified: the adapter still has to report the lifecycle.
    expect(dispatched.execution.state).toBe("accepted");
    expect(dispatched.execution.verification).toBe("unverified");
  });

  it("cannot reach verified without evidence", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    if (!dispatched.ok) throw new Error("expected acceptance");

    const noEvidence = service.reportState(dispatched.execution.requestId, "verified");
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.code).toBe("EVIDENCE_REQUIRED");
  });

  it("walks the full lifecycle to verified with evidence", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    if (!dispatched.ok) throw new Error("expected acceptance");
    const id = dispatched.execution.requestId;

    expect(service.reportState(id, "transmitted").ok).toBe(true);
    expect(service.reportState(id, "acknowledged").ok).toBe(true);
    const verified = service.reportState(id, "verified", { evidence: "characteristic value read back" });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.execution.state).toBe("verified");
      expect(verified.execution.verification).toBe("verified");
      expect(verified.execution.result?.evidence).toBe("characteristic value read back");
    }
  });

  it("refuses to skip from accepted straight to verified", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    if (!dispatched.ok) throw new Error("expected acceptance");
    const skipped = service.reportState(dispatched.execution.requestId, "verified", { evidence: "trust me" });
    expect(skipped.ok).toBe(false);
    if (!skipped.ok) expect(skipped.code).toBe("ILLEGAL_TRANSITION");
  });

  it("records a connection loss as a terminal failure", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    if (!dispatched.ok) throw new Error("expected acceptance");
    const id = dispatched.execution.requestId;
    service.reportState(id, "transmitted");
    const lost = service.reportState(id, "connection-lost");
    expect(lost.ok).toBe(true);
    if (lost.ok) {
      expect(lost.execution.state).toBe("connection-lost");
      expect(lost.execution.verification).toBe("failed");
    }
  });

  it("keeps the audit log intact across a discovery-driven execution", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(toDeviceProfile(observation(), { platform: "android" }));
    service.registerCommand(readCommand);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    const dispatched = service.dispatch({
      deviceId: deviceIdFromAddress("AA:BB:CC:DD:EE:01"),
      commandId: "bluetooth.gatt.read",
      args: { serviceId: HEART_RATE_SERVICE, characteristicId: HEART_RATE_MEASUREMENT },
    });
    if (!dispatched.ok) throw new Error("expected acceptance");
    service.reportState(dispatched.execution.requestId, "transmitted");
    service.reportState(dispatched.execution.requestId, "acknowledged");
    service.reportState(dispatched.execution.requestId, "verified", { evidence: "read back" });

    expect(service.engine.auditLog()).toHaveLength(4);
    expect(service.engine.verifyAuditIntegrity()).toEqual({ ok: true, brokenAt: null });
  });
});
