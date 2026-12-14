/**
 * M0.7.2 — GATT command execution regression suite.
 *
 * Exercises the execution path end to end without a radio: the native layer is
 * replaced by an injected fake, and everything above it — planning against
 * discovered evidence, the lifecycle, the audit log — is the real code.
 *
 * The tests that matter most are the negative ones. An execution path is only
 * trustworthy if:
 *
 *   - a characteristic that did not report the property is refused, even when
 *     the device carries the capability;
 *   - a device that was never enumerated is refused;
 *   - a native call that returns without acknowledging is a failure, not a
 *     success;
 *   - a read that returns no value is a failure;
 *   - every attempt, including a refusal, leaves an audit entry.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  BluetoothAdapter,
  DeviceService,
  capabilityForOperation,
  characteristicSupports,
  gattDeviceView,
  isWellFormedOutcome,
  planGattCommand,
  propertiesForOperation,
  terminalStateForOutcome,
  toDeviceProfile,
  type GattCommandOutcome,
  type GattObservation,
} from "../shared/device";
import {
  setNativeDeviceModuleForTesting,
  type NativeDeviceModule,
} from "../shared/device/adapters/native-bridge";

const NOW = 1_700_000_000_000;

const HEART_RATE_SERVICE = "0000180d-0000-1000-8000-00805f9b34fb";
const HEART_RATE_MEASUREMENT = "00002a37-0000-1000-8000-00805f9b34fb";
const BATTERY_SERVICE = "0000180f-0000-1000-8000-00805f9b34fb";
const BATTERY_LEVEL = "00002a19-0000-1000-8000-00805f9b34fb";
const DEVICE_INFO_SERVICE = "0000180a-0000-1000-8000-00805f9b34fb";
const FIRMWARE_REVISION = "00002a26-0000-1000-8000-00805f9b34fb";

function observation(overrides: Partial<GattObservation> = {}): GattObservation {
  return {
    address: "AA:BB:CC:DD:EE:01",
    name: "Polar H10",
    rssi: -55,
    connectable: true,
    observedAt: NOW,
    services: [
      {
        uuid: HEART_RATE_SERVICE,
        primary: true,
        characteristics: [{ uuid: HEART_RATE_MEASUREMENT, properties: ["read", "notify"] }],
      },
      {
        uuid: BATTERY_SERVICE,
        primary: true,
        characteristics: [{ uuid: BATTERY_LEVEL, properties: ["read"] }],
      },
      {
        uuid: DEVICE_INFO_SERVICE,
        primary: true,
        characteristics: [{ uuid: FIRMWARE_REVISION, properties: ["read"] }],
      },
    ],
    ...overrides,
  };
}

function profile(overrides: Partial<GattObservation> = {}) {
  return toDeviceProfile(observation(overrides), { platform: "android" });
}

/** A native module whose GATT execution returns whatever the test asks for. */
function fakeModule(outcome: Partial<GattCommandOutcome> | (() => Promise<unknown>)): NativeDeviceModule {
  return {
    getAdapterStatus: async () => ({
      adapter: "bluetooth",
      platform: "android",
      available: true,
      implemented: true,
      reason: null,
      detail: "fake",
      permissions: [],
    }),
    requestPermissions: async () => [],
    discover: async () => [],
    connect: async () => {
      throw new Error("not used");
    },
    disconnect: async () => undefined,
    getDiagnostics: async () => ({ counters: {}, notes: [] }),
    discoverGatt: async () => ({
      status: "ok",
      detail: "Scan completed.",
      devices: [observation()],
      elapsedMs: 12,
    }),
    executeGatt: async () => {
      if (typeof outcome === "function") return outcome();
      return {
        status: "ok",
        detail: "done",
        value: null,
        acknowledged: true,
        evidence: "gatt-read:evidence",
        elapsedMs: 5,
        ...outcome,
      };
    },
  };
}

/** Build a service with a discovered device already registered. */
async function serviceWithDevice(module: NativeDeviceModule | null) {
  setNativeDeviceModuleForTesting(module);
  const service = new DeviceService({
    platform: "android",
    now: () => NOW,
    newId: (() => {
      let counter = 0;
      return () => `req-${++counter}`;
    })(),
    sessionId: "session-test",
  });
  const adapter = service.adapter("bluetooth") as BluetoothAdapter;
  const result = await adapter.discoverGatt({ timeoutMs: 1_000, enumerateServices: true });
  if (!result.ok) throw new Error(`discovery failed: ${result.code}`);
  for (const item of result.value.profiles) service.registry.register(item);
  const deviceId = result.value.profiles[0].deviceId;
  return { service, adapter, deviceId };
}

beforeEach(() => {
  setNativeDeviceModuleForTesting(undefined);
});

describe("operation ↔ property mapping", () => {
  it("maps each operation to the capability it requires", () => {
    expect(capabilityForOperation("read")).toBe("bluetooth.gatt.read");
    expect(capabilityForOperation("write")).toBe("bluetooth.gatt.write");
    expect(capabilityForOperation("subscribe")).toBe("bluetooth.gatt.subscribe");
    // Unsubscribe shares subscribe's capability: a device that can be
    // subscribed to can be unsubscribed from.
    expect(capabilityForOperation("unsubscribe")).toBe("bluetooth.gatt.subscribe");
  });

  it("permits an operation only when a reported property justifies it", () => {
    const readable = { id: "x", properties: ["read"] };
    expect(characteristicSupports(readable, "read")).toBe(true);
    expect(characteristicSupports(readable, "write")).toBe(false);
    expect(characteristicSupports(readable, "subscribe")).toBe(false);

    const notifiable = { id: "y", properties: ["notify"] };
    expect(characteristicSupports(notifiable, "subscribe")).toBe(true);
    expect(characteristicSupports(notifiable, "unsubscribe")).toBe(true);
    expect(characteristicSupports(notifiable, "read")).toBe(false);

    const writable = { id: "z", properties: ["write-no-response"] };
    expect(characteristicSupports(writable, "write")).toBe(true);
  });

  it("treats a characteristic with no properties as supporting nothing", () => {
    const empty = { id: "e", properties: [] };
    for (const operation of ["read", "write", "subscribe", "unsubscribe"] as const) {
      expect(characteristicSupports(empty, operation)).toBe(false);
    }
  });

  it("does not treat broadcast or extended-properties as an operation", () => {
    const descriptive = { id: "d", properties: ["broadcast", "extended-properties"] };
    for (const operation of ["read", "write", "subscribe", "unsubscribe"] as const) {
      expect(characteristicSupports(descriptive, operation)).toBe(false);
    }
  });

  it("keeps propertiesForOperation and capabilityForOperation in step", () => {
    // Every property that justifies an operation must be one the discovery
    // layer maps to that operation's capability.
    expect(propertiesForOperation("read")).toEqual(["read"]);
    expect(propertiesForOperation("write")).toContain("write");
    expect(propertiesForOperation("subscribe")).toContain("notify");
  });
});

describe("planning against discovered evidence", () => {
  it("plans a read when the characteristic reported read", () => {
    const plan = planGattCommand({
      profile: profile(),
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.capabilityId).toBe("bluetooth.gatt.read");
      expect(plan.evidence).toContain("gatt:");
    }
  });

  it("refuses a write when the characteristic never reported a write property", () => {
    const plan = planGattCommand({
      profile: profile(),
      deviceId: "d",
      sessionId: "s",
      operation: "write",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      value: "AQID",
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.refusal.code).toBe("OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC");
      expect(plan.refusal.state).toBe("unsupported");
    }
  });

  it("refuses a read on a characteristic that only reported notify", () => {
    const notifyOnly = profile({
      services: [
        {
          uuid: HEART_RATE_SERVICE,
          primary: true,
          characteristics: [{ uuid: HEART_RATE_MEASUREMENT, properties: ["notify"] }],
        },
      ],
    });
    const plan = planGattCommand({
      profile: notifyOnly,
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC");
  });

  it("refuses a device that was never enumerated", () => {
    const advertisementOnly = profile({ services: [] });
    expect(advertisementOnly.verification).toBe("unverified");
    const plan = planGattCommand({
      profile: advertisementOnly,
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("DEVICE_NOT_ENUMERATED");
  });

  it("refuses an unregistered device", () => {
    const plan = planGattCommand({
      profile: null,
      deviceId: "ghost",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("DEVICE_NOT_REGISTERED");
  });

  it("refuses a service that was not discovered", () => {
    const plan = planGattCommand({
      profile: profile(),
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: "00001899-0000-1000-8000-00805f9b34fb",
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("SERVICE_NOT_DISCOVERED");
  });

  it("refuses a characteristic that was not discovered in the service", () => {
    const plan = planGattCommand({
      profile: profile(),
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: BATTERY_LEVEL,
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("CHARACTERISTIC_NOT_DISCOVERED");
  });

  it("requires a base64 value for a write and rejects a non-base64 one", () => {
    const writable = profile({
      services: [
        {
          uuid: HEART_RATE_SERVICE,
          primary: true,
          characteristics: [{ uuid: HEART_RATE_MEASUREMENT, properties: ["write"] }],
        },
      ],
    });
    const base = {
      profile: writable,
      deviceId: "d",
      sessionId: "s",
      operation: "write" as const,
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      requestId: "r1",
      now: NOW,
    };
    const missing = planGattCommand({ ...base, value: null });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.refusal.code).toBe("WRITE_VALUE_REQUIRED");

    const invalid = planGattCommand({ ...base, value: "not base64!!" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.refusal.code).toBe("WRITE_VALUE_NOT_BASE64");

    const valid = planGattCommand({ ...base, value: "AQID" });
    expect(valid.ok).toBe(true);
  });

  it("rejects a value on an operation that does not take one", () => {
    const plan = planGattCommand({
      profile: profile(),
      deviceId: "d",
      sessionId: "s",
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      value: "AQID",
      requestId: "r1",
      now: NOW,
    });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.refusal.code).toBe("VALUE_NOT_ALLOWED");
  });
});

describe("native outcome validation", () => {
  it("accepts a well-formed outcome", () => {
    expect(
      isWellFormedOutcome({
        status: "ok",
        detail: "done",
        value: "AQID",
        acknowledged: true,
        evidence: "e",
        elapsedMs: 3,
      }),
    ).toBe(true);
  });

  it("rejects a payload with an unknown status", () => {
    expect(
      isWellFormedOutcome({ status: "success", detail: "", value: null, acknowledged: true, evidence: null, elapsedMs: 1 }),
    ).toBe(false);
  });

  it("rejects a payload missing acknowledged", () => {
    expect(isWellFormedOutcome({ status: "ok", detail: "", value: null, evidence: null, elapsedMs: 1 })).toBe(false);
  });

  it("rejects a non-object payload", () => {
    expect(isWellFormedOutcome(null)).toBe(false);
    expect(isWellFormedOutcome("ok")).toBe(false);
  });
});

describe("outcome → lifecycle state", () => {
  const base: GattCommandOutcome = {
    status: "ok",
    detail: "done",
    value: null,
    acknowledged: true,
    evidence: "e",
    elapsedMs: 1,
  };

  it("verifies a read that acknowledged and returned a value", () => {
    const terminal = terminalStateForOutcome({ ...base, value: "AQID" }, "read");
    expect(terminal.state).toBe("verified");
  });

  it("fails a read that acknowledged but returned no value", () => {
    const terminal = terminalStateForOutcome({ ...base, value: null }, "read");
    expect(terminal.state).toBe("failed");
    expect(terminal.code).toBe("READ_RETURNED_NO_VALUE");
  });

  it("fails an outcome that was not acknowledged, even when status is ok", () => {
    const terminal = terminalStateForOutcome({ ...base, acknowledged: false, value: "AQID" }, "read");
    expect(terminal.state).toBe("failed");
    expect(terminal.code).toBe("NOT_ACKNOWLEDGED");
  });

  it("fails an acknowledged outcome with no evidence", () => {
    const terminal = terminalStateForOutcome({ ...base, evidence: null, value: "AQID" }, "read");
    expect(terminal.state).toBe("failed");
    expect(terminal.code).toBe("EVIDENCE_REQUIRED");
  });

  it("maps each native failure status to its own state", () => {
    expect(terminalStateForOutcome({ ...base, status: "unsupported" }, "read").state).toBe("unsupported");
    expect(terminalStateForOutcome({ ...base, status: "permission-denied" }, "read").state).toBe("permission-denied");
    expect(terminalStateForOutcome({ ...base, status: "connection-lost" }, "read").state).toBe("connection-lost");
    expect(terminalStateForOutcome({ ...base, status: "failed" }, "read").state).toBe("failed");
  });
});

describe("end-to-end execution through the service", () => {
  it("verifies a read that the platform acknowledged with a value", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(true);
    expect(report.execution.state).toBe("verified");
    expect(report.execution.result?.payload.value).toBe("AQID");
    expect(report.execution.verification).toBe("verified");
  });

  it("records the full transition history for a verified read", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    const states = report.execution.transitions.map((transition) => transition.to);
    // The full lifecycle: the platform must acknowledge before the result can be
    // verified. A jump from transmitted straight to verified is illegal.
    expect(states).toEqual(["accepted", "transmitted", "acknowledged", "verified"]);
  });

  it("refuses a write the characteristic does not support, without calling native", async () => {
    let called = false;
    const module = fakeModule(async () => {
      called = true;
      return { status: "ok", detail: "", value: null, acknowledged: true, evidence: "e", elapsedMs: 1 };
    });
    const { service, deviceId } = await serviceWithDevice(module);
    const report = await service.executeGatt({
      deviceId,
      operation: "write",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      value: "AQID",
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("unsupported");
    expect(report.execution.error?.code).toBe("OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC");
    expect(called).toBe(false);
  });

  it("returns unsupported when the native module has no executeGatt", async () => {
    const module = fakeModule({});
    delete (module as { executeGatt?: unknown }).executeGatt;
    const { service, deviceId } = await serviceWithDevice(module);
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("failed");
    expect(report.execution.error?.code).toBe("GATT_EXECUTION_NOT_IN_MODULE");
  });

  it("returns unsupported when the native module is absent entirely", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    // Remove the module after discovery, simulating a build without it.
    setNativeDeviceModuleForTesting(null);
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("failed");
    expect(report.execution.error?.code).toBe("NATIVE_MODULE_ABSENT");
  });

  it("reports permission-denied when the platform denies the operation", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ status: "permission-denied", acknowledged: false }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("permission-denied");
  });

  it("refuses before dispatch when the permission is already denied", async () => {
    let called = false;
    const module = fakeModule(async () => {
      called = true;
      return { status: "ok", detail: "", value: "AQID", acknowledged: true, evidence: "e", elapsedMs: 1 };
    });
    const { service, deviceId } = await serviceWithDevice(module);
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "denied");
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("permission-denied");
    expect(called).toBe(false);
  });

  it("reports connection-lost when the peripheral disconnects", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ status: "connection-lost", acknowledged: false }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("connection-lost");
  });

  it("reports failed when the native call throws", async () => {
    const { service, deviceId } = await serviceWithDevice(
      fakeModule(async () => {
        throw new Error("radio exploded");
      }),
    );
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("failed");
    expect(report.execution.error?.message).toContain("radio exploded");
  });

  it("fails a read the platform acknowledged without a value", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: null }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("failed");
    expect(report.execution.error?.code).toBe("READ_RETURNED_NO_VALUE");
  });

  it("fails an outcome that was not acknowledged", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ acknowledged: false, value: "AQID" }));
    const report = await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("failed");
    expect(report.execution.error?.code).toBe("NOT_ACKNOWLEDGED");
  });

  it("verifies a subscribe the platform acknowledged", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: null, evidence: "gatt-subscribe:e" }));
    const report = await service.executeGatt({
      deviceId,
      operation: "subscribe",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(true);
    expect(report.execution.state).toBe("verified");
  });

  it("refuses a subscribe on a characteristic that only reported read", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({}));
    const report = await service.executeGatt({
      deviceId,
      operation: "subscribe",
      serviceUuid: BATTERY_SERVICE,
      characteristicUuid: BATTERY_LEVEL,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.state).toBe("unsupported");
  });

  it("refuses a device the adapter never observed", async () => {
    const { service } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    // Register a profile the adapter did not observe, so it has no address.
    const foreign = profile({ address: "11:22:33:44:55:66" });
    service.registry.register(foreign);
    const report = await service.executeGatt({
      deviceId: foreign.deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(report.ok).toBe(false);
    expect(report.execution.error?.code).toBe("DEVICE_NOT_OBSERVED");
  });
});

describe("audit log integrity", () => {
  it("records an entry for a verified execution", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    const log = service.engine.auditLog();
    expect(log.length).toBeGreaterThanOrEqual(3);
    expect(log.map((entry) => entry.state)).toContain("verified");
    expect(service.engine.verifyAuditIntegrity().ok).toBe(true);
  });

  it("records an entry for a refused execution", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({}));
    await service.executeGatt({
      deviceId,
      operation: "write",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      value: "AQID",
    });
    const log = service.engine.auditLog();
    expect(log.length).toBe(1);
    expect(log[0].state).toBe("unsupported");
    expect(log[0].code).toBe("OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC");
    expect(service.engine.verifyAuditIntegrity().ok).toBe(true);
  });

  it("keeps the chain intact across mixed outcomes", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    await service.executeGatt({
      deviceId,
      operation: "write",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
      value: "AQID",
    });
    await service.executeGatt({
      deviceId,
      operation: "subscribe",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(service.engine.verifyAuditIntegrity().ok).toBe(true);
    expect(service.engine.auditLog().length).toBeGreaterThanOrEqual(5);
  });

  it("scopes executions to the session", async () => {
    const { service, deviceId } = await serviceWithDevice(fakeModule({ value: "AQID" }));
    await service.executeGatt({
      deviceId,
      operation: "read",
      serviceUuid: HEART_RATE_SERVICE,
      characteristicUuid: HEART_RATE_MEASUREMENT,
    });
    expect(service.engine.listBySession("session-test").length).toBe(1);
    expect(service.engine.listBySession("other-session").length).toBe(0);
  });
});

describe("device view model", () => {
  it("returns null for a device that does not exist", () => {
    expect(gattDeviceView(null, true)).toBeNull();
  });

  it("marks a device unavailable when the adapter cannot run", () => {
    const view = gattDeviceView(profile(), false);
    expect(view?.state).toBe("unavailable");
    expect(view?.verified).toBe(false);
    expect(view?.services).toEqual([]);
  });

  it("marks an advertisement-only device as not enumerated", () => {
    const view = gattDeviceView(profile({ services: [] }), true);
    expect(view?.state).toBe("not-enumerated");
    expect(view?.verified).toBe(false);
    expect(view?.services).toEqual([]);
    expect(view?.characteristicCount).toBe(0);
  });

  it("lists services and characteristics with the reported properties", () => {
    const view = gattDeviceView(profile(), true);
    expect(view?.state).toBe("enumerated");
    expect(view?.verified).toBe(true);
    expect(view?.services.length).toBe(3);
    const heartRate = view?.services.find((service) => service.uuid === HEART_RATE_SERVICE);
    expect(heartRate?.characteristics[0].uuid).toBe(HEART_RATE_MEASUREMENT);
    expect(heartRate?.characteristics[0].properties).toEqual(["read", "notify"]);
  });

  it("marks an operation unavailable with a reason when the property is absent", () => {
    const view = gattDeviceView(profile(), true);
    const heartRate = view?.services.find((service) => service.uuid === HEART_RATE_SERVICE);
    const write = heartRate?.characteristics[0].operations.find((operation) => operation.operation === "write");
    expect(write?.available).toBe(false);
    expect(write?.reason).toContain("does not permit");
  });

  it("marks a characteristic with no properties as supporting nothing", () => {
    const view = gattDeviceView(
      profile({
        services: [
          {
            uuid: HEART_RATE_SERVICE,
            primary: true,
            characteristics: [{ uuid: HEART_RATE_MEASUREMENT, properties: [] }],
          },
        ],
      }),
      true,
    );
    const characteristic = view?.services[0].characteristics[0];
    expect(characteristic?.hasNoProperties).toBe(true);
    expect(characteristic?.operations.every((operation) => !operation.available)).toBe(true);
  });

  it("reports the operations available anywhere on the device", () => {
    const view = gattDeviceView(profile(), true);
    expect(view?.availableOperations).toContain("read");
    expect(view?.availableOperations).toContain("subscribe");
    expect(view?.availableOperations).not.toContain("write");
  });

  it("flags a service discovered without characteristic details", () => {
    const legacy = profile();
    // Simulate a profile serialized before M0.7.2.
    const stripped = {
      ...legacy,
      services: legacy.services.map((service) => {
        const { characteristicDetails: _dropped, ...rest } = service;
        return rest;
      }),
    };
    const view = gattDeviceView(stripped, true);
    expect(view?.services[0].characteristicsUnknown).toBe(true);
    expect(view?.services[0].characteristics).toEqual([]);
  });
});
