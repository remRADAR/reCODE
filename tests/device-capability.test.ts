import { beforeEach, describe, expect, it } from "vitest";
import {
  CommandEngine,
  DeviceRegistry,
  DeviceService,
  GENESIS_HASH,
  canTransition,
  createCapability,
  createEmptyProfile,
  deviceIdentityKey,
  isTerminalCommandState,
  mergeProfiles,
  validateArguments,
  validateCapability,
  validateProfile,
  type CommandDefinition,
  type DeviceProfile,
  type PermissionId,
  type PermissionStatus,
} from "../shared/device";
import { COMMAND_CATALOGUE, destructiveCommands } from "../shared/device/catalogue";
import { BluetoothAdapter } from "../shared/device/adapters/bluetooth";
import { UsbAdbAdapter } from "../shared/device/adapters/usb-adb";
import { InfraredAdapter } from "../shared/device/adapters/infrared";
import { BrowserAdapter } from "../shared/device/adapters/browser";
import { setNativeDeviceModuleForTesting } from "../shared/device/adapters/native-bridge";

const NOW = 1_700_000_000_000;

function profile(overrides: Partial<DeviceProfile> = {}): DeviceProfile {
  return {
    ...createEmptyProfile({
      deviceId: "dev-1",
      adapter: "bluetooth",
      platform: "android",
      connectionType: "bluetooth-le",
      name: "Test Sensor",
      manufacturer: "Acme",
      transportRef: "ref-abc",
    }),
    ...overrides,
  };
}

function capability(id = "bluetooth.gatt.read", overrides: Partial<Parameters<typeof createCapability>[0]> = {}) {
  return createCapability({
    id,
    label: "Read",
    adapter: "bluetooth",
    protocol: "bluetooth.gatt",
    provenance: "protocol-discovered",
    reference: "gatt:0000180d",
    observedAt: NOW,
    ...overrides,
  });
}

function definition(overrides: Partial<CommandDefinition> = {}): CommandDefinition {
  return {
    commandId: "bluetooth.gatt.read",
    label: "Read",
    adapter: "bluetooth",
    protocol: "bluetooth.gatt",
    requiredCapabilities: ["bluetooth.gatt.read"],
    requiredPermissions: [],
    argumentSchema: [],
    destructive: false,
    requiresConfirmation: false,
    implemented: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Capability registration
// ---------------------------------------------------------------------------
describe("capability registration", () => {
  it("registers a capability that carries provenance and evidence", () => {
    const registry = new DeviceRegistry();
    expect(registry.register(profile()).ok).toBe(true);
    const result = registry.addCapability("dev-1", capability());
    expect(result.ok).toBe(true);
    expect(registry.hasCapability("dev-1", "bluetooth.gatt.read")).toBe(true);
  });

  it("refuses a capability with no evidence reference", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    const broken = { ...capability(), evidence: { source: "protocol" as const, reference: "", observedAt: NOW } };
    const result = registry.addCapability("dev-1", broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("MISSING_EVIDENCE");
  });

  it("refuses a capability whose provenance contradicts its evidence source", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    const contradictory = {
      ...capability(),
      provenance: "protocol-discovered" as const,
      evidence: { source: "user" as const, reference: "prompt-1", observedAt: NOW },
    };
    const result = registry.addCapability("dev-1", contradictory);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("MISSING_EVIDENCE");
  });

  it("refuses a malformed capability id", () => {
    const result = validateCapability({ ...capability(), id: "Bluetooth GATT Read" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INVALID_CAPABILITY_ID");
  });

  it("refuses a duplicate capability on the same device", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    expect(registry.addCapability("dev-1", capability()).ok).toBe(true);
    const second = registry.addCapability("dev-1", capability());
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("DUPLICATE_CAPABILITY");
  });

  it("refuses a capability for an unknown device", () => {
    const registry = new DeviceRegistry();
    const result = registry.addCapability("ghost", capability());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("UNKNOWN_DEVICE");
  });

  it("accepts user-confirmed provenance only with a user evidence source", () => {
    const confirmed = capability("bluetooth.spp.send", {
      provenance: "user-confirmed",
      reference: "confirmation:2026-12-14",
    });
    expect(validateCapability(confirmed).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Duplicate device detection
// ---------------------------------------------------------------------------
describe("duplicate device detection", () => {
  it("rejects a second device with the same transport reference", () => {
    const registry = new DeviceRegistry();
    expect(registry.register(profile()).ok).toBe(true);
    const duplicate = registry.register(profile({ deviceId: "dev-2" }));
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe("DUPLICATE_DEVICE");
  });

  it("merges a re-discovery of the same device instead of forking it", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    const again = registry.register(profile({ name: "Renamed Sensor" }));
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.merged).toBe(true);
      expect(again.profile.deviceId).toBe("dev-1");
      expect(registry.size).toBe(1);
    }
  });

  it("keys identity on adapter plus transport reference, not on name", () => {
    const a = deviceIdentityKey({ adapter: "bluetooth", transportRef: "REF-1", manufacturer: "Acme", name: "A" });
    const b = deviceIdentityKey({ adapter: "bluetooth", transportRef: "ref-1", manufacturer: "Other", name: "B" });
    expect(a).toBe(b);
  });

  it("falls back to a normalized name key when no transport reference exists", () => {
    const a = deviceIdentityKey({ adapter: "infrared", transportRef: null, manufacturer: "Acme", name: "TV" });
    const b = deviceIdentityKey({ adapter: "infrared", transportRef: null, manufacturer: " acme ", name: " tv " });
    expect(a).toBe(b);
  });

  it("allows the same transport reference on different adapters", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    const other = registry.register(profile({ deviceId: "dev-2", adapter: "usb-adb", connectionType: "usb" }));
    expect(other.ok).toBe(true);
  });

  it("merges capabilities without losing the newer evidence", () => {
    const existing = profile({ capabilities: [capability()] });
    const incoming = profile({
      capabilities: [capability("bluetooth.gatt.read", { reference: "gatt:newer" })],
      lastDiscoveredAt: NOW + 1000,
    });
    const merged = mergeProfiles(existing, incoming);
    expect(merged.capabilities).toHaveLength(1);
    expect(merged.capabilities[0].evidence.reference).toBe("gatt:newer");
    expect(merged.lastDiscoveredAt).toBe(NOW + 1000);
  });
});

// ---------------------------------------------------------------------------
// 3. Device profile validation
// ---------------------------------------------------------------------------
describe("device profile validation", () => {
  it("accepts a well-formed profile", () => {
    expect(validateProfile(profile()).ok).toBe(true);
  });

  it("rejects a profile with no device id", () => {
    const result = validateProfile(profile({ deviceId: "" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INVALID_PROFILE");
  });

  it("rejects an over-long device id", () => {
    const result = validateProfile(profile({ deviceId: "x".repeat(129) }));
    expect(result.ok).toBe(false);
  });

  it("rejects a profile whose capability list contains a duplicate", () => {
    const result = validateProfile(profile({ capabilities: [capability(), capability()] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("DUPLICATE_CAPABILITY");
  });

  it("rejects a profile with a non-array capability field", () => {
    const broken = { ...profile(), capabilities: null as unknown as DeviceProfile["capabilities"] };
    const result = validateProfile(broken);
    expect(result.ok).toBe(false);
  });

  it("defaults a new profile to unverified and discovered", () => {
    const fresh = createEmptyProfile({ deviceId: "d", adapter: "bluetooth", platform: "android", connectionType: "bluetooth-le" });
    expect(fresh.verification).toBe("unverified");
    expect(fresh.connectionState).toBe("discovered");
    expect(fresh.lastDiscoveredAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. Permission denial
// ---------------------------------------------------------------------------
describe("permission denial", () => {
  let engine: CommandEngine;
  let statuses: Map<PermissionId, PermissionStatus>;

  beforeEach(() => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    statuses = new Map();
    engine = new CommandEngine({
      capabilities: registry,
      permissions: (permission) => statuses.get(permission) ?? "undetermined",
      now: () => NOW,
      newId: () => "req-1",
    });
    engine.registerCommand(
      definition({
        requiredPermissions: [
          { id: "android.permission.BLUETOOTH_CONNECT", rationale: "Connect", required: true, platform: "android" },
        ],
      }),
    );
  });

  it("refuses dispatch when the permission is denied", () => {
    statuses.set("android.permission.BLUETOOTH_CONNECT", "denied");
    const result = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state).toBe("permission-denied");
      expect(result.error.code).toBe("PERMISSION_DENIED");
      expect(result.error.retryable).toBe(false);
    }
  });

  it("marks an undetermined permission as retryable", () => {
    const result = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.retryable).toBe(true);
  });

  it("allows dispatch once the permission is granted", () => {
    statuses.set("android.permission.BLUETOOTH_CONNECT", "granted");
    const result = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    expect(result.ok).toBe(true);
  });

  it("records a permission denial in the audit log", () => {
    statuses.set("android.permission.BLUETOOTH_CONNECT", "denied");
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (validation.ok) throw new Error("expected denial");
    engine.recordRejection({
      deviceId: "dev-1",
      commandId: "bluetooth.gatt.read",
      sessionId: "s1",
      state: validation.state,
      error: validation.error,
    });
    const log = engine.auditLog();
    expect(log).toHaveLength(1);
    expect(log[0].state).toBe("permission-denied");
    expect(log[0].code).toBe("PERMISSION_DENIED");
  });
});

// ---------------------------------------------------------------------------
// 5. Unsupported commands
// ---------------------------------------------------------------------------
describe("unsupported commands", () => {
  it("reports an unknown command as unsupported", () => {
    const engine = new CommandEngine({ capabilities: new DeviceRegistry(), permissions: () => "granted" });
    const result = engine.validate({ deviceId: "dev-1", commandId: "nope.nope", sessionId: "s1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state).toBe("unsupported");
      expect(result.error.code).toBe("COMMAND_UNKNOWN");
    }
  });

  it("reports a registered-but-unimplemented command as unsupported", () => {
    const engine = new CommandEngine({ capabilities: new DeviceRegistry(), permissions: () => "granted" });
    engine.registerCommand(definition({ implemented: false }));
    const result = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("COMMAND_NOT_IMPLEMENTED");
  });

  it("reports a missing capability as unsupported", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted" });
    engine.registerCommand(definition());
    const result = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state).toBe("unsupported");
      expect(result.error.code).toBe("CAPABILITY_MISSING");
    }
  });

  it("every catalogue entry is unimplemented in M0.7", () => {
    expect(COMMAND_CATALOGUE.length).toBeGreaterThan(0);
    expect(COMMAND_CATALOGUE.every((entry) => entry.implemented === false)).toBe(true);
  });

  it("classifies destructive commands and requires confirmation for each", () => {
    const destructive = destructiveCommands();
    expect(destructive.length).toBeGreaterThan(0);
    expect(destructive.every((entry) => entry.requiresConfirmation)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Command lifecycle states
// ---------------------------------------------------------------------------
describe("command lifecycle", () => {
  function acceptedEngine() {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({
      capabilities: registry,
      permissions: () => "granted",
      now: () => NOW,
      newId: () => "req-1",
    });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    return { engine, execution: engine.accept(validation.request) };
  }

  it("starts in accepted and walks the full happy path", () => {
    const { engine, execution } = acceptedEngine();
    expect(execution.state).toBe("accepted");
    expect(engine.transition("req-1", "transmitted", "adapter").ok).toBe(true);
    expect(engine.transition("req-1", "acknowledged", "adapter").ok).toBe(true);
    const verified = engine.transition("req-1", "verified", "verifier", {
      result: { payload: {}, evidence: "characteristic read returned 4 bytes", verifiedAt: NOW },
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.execution.state).toBe("verified");
      expect(verified.execution.verification).toBe("verified");
      expect(verified.execution.transitions.map((t) => t.to)).toEqual(["accepted", "transmitted", "acknowledged", "verified"]);
    }
  });

  it("refuses to jump from accepted straight to verified", () => {
    const { engine } = acceptedEngine();
    const result = engine.transition("req-1", "verified", "ui");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("ILLEGAL_TRANSITION");
  });

  it("refuses to skip acknowledged", () => {
    const { engine } = acceptedEngine();
    engine.transition("req-1", "transmitted", "adapter");
    const result = engine.transition("req-1", "verified", "verifier");
    expect(result.ok).toBe(false);
  });

  it("refuses any transition out of a terminal state", () => {
    const { engine } = acceptedEngine();
    engine.transition("req-1", "failed", "adapter");
    const result = engine.transition("req-1", "verified", "verifier");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("TERMINAL_STATE");
  });

  it("exposes the transition table consistently", () => {
    expect(canTransition("accepted", "transmitted")).toBe(true);
    expect(canTransition("accepted", "verified")).toBe(false);
    expect(canTransition("transmitted", "acknowledged")).toBe(true);
    expect(canTransition("acknowledged", "verified")).toBe(true);
    expect(isTerminalCommandState("verified")).toBe(true);
    expect(isTerminalCommandState("accepted")).toBe(false);
  });

  it("requires evidence before a command can be verified through the service", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(profile({ capabilities: [capability()] }));
    service.registerCommand(definition());
    const dispatched = service.dispatch({ deviceId: "dev-1", commandId: "bluetooth.gatt.read" });
    expect(dispatched.ok).toBe(true);
    service.reportState("req-1", "transmitted");
    service.reportState("req-1", "acknowledged");
    const noEvidence = service.reportState("req-1", "verified");
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.code).toBe("EVIDENCE_REQUIRED");
    const withEvidence = service.reportState("req-1", "verified", { evidence: "read returned 4 bytes" });
    expect(withEvidence.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Device disconnection
// ---------------------------------------------------------------------------
describe("device disconnection", () => {
  it("moves a device out of the connected list", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ connectionState: "connected" }));
    expect(registry.listConnected()).toHaveLength(1);
    registry.setConnectionState("dev-1", "disconnected");
    expect(registry.listConnected()).toHaveLength(0);
    expect(registry.get("dev-1")?.connectionState).toBe("disconnected");
  });

  it("reports connection-lost as a terminal command state", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    engine.accept(validation.request);
    engine.transition("req-1", "transmitted", "adapter");
    const lost = engine.transition("req-1", "connection-lost", "adapter", {
      error: { code: "CONNECTION_LOST", message: "Device went out of range.", retryable: true },
    });
    expect(lost.ok).toBe(true);
    if (lost.ok) {
      expect(lost.execution.state).toBe("connection-lost");
      expect(lost.execution.verification).toBe("failed");
    }
  });

  it("refuses to verify a command after the connection was lost", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    engine.accept(validation.request);
    engine.transition("req-1", "connection-lost", "adapter");
    expect(engine.transition("req-1", "verified", "verifier").ok).toBe(false);
  });

  it("removes a device from the registry entirely", () => {
    const registry = new DeviceRegistry();
    registry.register(profile());
    expect(registry.remove("dev-1")).toBe(true);
    expect(registry.get("dev-1")).toBeNull();
    expect(registry.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 8. Failed command execution
// ---------------------------------------------------------------------------
describe("failed command execution", () => {
  it("records a failure with a retryable flag and no result", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    engine.accept(validation.request);
    engine.transition("req-1", "transmitted", "adapter");
    const failed = engine.transition("req-1", "failed", "adapter", {
      error: { code: "GATT_ERROR", message: "Characteristic read timed out.", retryable: true },
    });
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.execution.state).toBe("failed");
      expect(failed.execution.error?.code).toBe("GATT_ERROR");
      expect(failed.execution.result).toBeNull();
      expect(failed.execution.verification).toBe("failed");
    }
  });

  it("rejects invalid arguments before dispatch", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(
      definition({
        argumentSchema: [{ name: "value", type: "bytes", required: true, maxLength: 8 }],
      }),
    );
    const result = engine.validate({
      deviceId: "dev-1",
      commandId: "bluetooth.gatt.read",
      sessionId: "s1",
      args: { value: "not base64!!" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state).toBe("rejected");
      expect(result.error.code).toBe("INVALID_ARGUMENTS");
    }
  });

  it("rejects unknown arguments", () => {
    expect(validateArguments([], { extra: 1 })).toMatch(/Unknown argument/);
  });

  it("rejects a shell metacharacter in a string argument", () => {
    const error = validateArguments(
      [{ name: "command", type: "string", required: true, forbiddenPattern: "[;&|`$]" }],
      { command: "ls; rm -rf /" },
    );
    expect(error).toMatch(/forbidden/);
  });

  it("rejects an out-of-range number", () => {
    const error = validateArguments([{ name: "timeoutMs", type: "number", required: true, min: 100, max: 1000 }], { timeoutMs: 5 });
    expect(error).toMatch(/below/);
  });

  it("rejects an enum value outside the allowed set", () => {
    const error = validateArguments([{ name: "mode", type: "enum", required: true, values: ["a", "b"] }], { mode: "c" });
    expect(error).toMatch(/must be one of/);
  });

  it("requires confirmation for a destructive command", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability("adb.reboot")] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(
      definition({
        commandId: "adb.reboot",
        requiredCapabilities: ["adb.reboot"],
        destructive: true,
        requiresConfirmation: true,
        argumentSchema: [{ name: "mode", type: "enum", required: true, values: ["system", "recovery"] }],
      }),
    );
    const unconfirmed = engine.validate({
      deviceId: "dev-1",
      commandId: "adb.reboot",
      sessionId: "s1",
      args: { mode: "system" },
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.error.code).toBe("CONFIRMATION_REQUIRED");

    const confirmed = engine.validate({
      deviceId: "dev-1",
      commandId: "adb.reboot",
      sessionId: "s1",
      args: { mode: "system" },
      confirmed: true,
    });
    expect(confirmed.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. Result verification
// ---------------------------------------------------------------------------
describe("result verification", () => {
  it("stores evidence and payload only on a verified command", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    const accepted = engine.accept(validation.request);
    expect(accepted.result).toBeNull();
    engine.transition("req-1", "transmitted", "adapter");
    engine.transition("req-1", "acknowledged", "adapter");
    const verified = engine.transition("req-1", "verified", "verifier", {
      result: { payload: { bytes: 4 }, evidence: "read returned 4 bytes", verifiedAt: NOW },
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.execution.result?.evidence).toBe("read returned 4 bytes");
      expect(verified.execution.result?.payload).toEqual({ bytes: 4 });
    }
  });

  it("never marks a command verified without a verifier transition", () => {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    const accepted = engine.accept(validation.request);
    engine.transition("req-1", "transmitted", "adapter");
    engine.transition("req-1", "acknowledged", "adapter");
    // Acknowledged is not verified: the device said it received the command, not
    // that the state changed.
    expect(engine.get("req-1")?.state).toBe("acknowledged");
    expect(engine.get("req-1")?.verification).toBe("unverified");
    expect(accepted.state).toBe("accepted");
  });
});

// ---------------------------------------------------------------------------
// 10. Audit log integrity
// ---------------------------------------------------------------------------
describe("audit log integrity", () => {
  function buildLog() {
    const registry = new DeviceRegistry();
    registry.register(profile({ capabilities: [capability()] }));
    const engine = new CommandEngine({ capabilities: registry, permissions: () => "granted", now: () => NOW, newId: () => "req-1" });
    engine.registerCommand(definition());
    const validation = engine.validate({ deviceId: "dev-1", commandId: "bluetooth.gatt.read", sessionId: "s1" });
    if (!validation.ok) throw new Error("expected acceptance");
    engine.accept(validation.request);
    engine.transition("req-1", "transmitted", "adapter");
    engine.transition("req-1", "acknowledged", "adapter");
    engine.transition("req-1", "verified", "verifier", {
      result: { payload: {}, evidence: "ok", verifiedAt: NOW },
    });
    return engine;
  }

  it("chains every entry to its predecessor", () => {
    const engine = buildLog();
    const log = engine.auditLog();
    expect(log.length).toBe(4);
    expect(log[0].previousHash).toBe(GENESIS_HASH);
    for (let index = 1; index < log.length; index += 1) {
      expect(log[index].previousHash).toBe(log[index - 1].hash);
    }
    expect(engine.verifyAuditIntegrity()).toEqual({ ok: true, brokenAt: null });
  });

  it("detects a modified entry", () => {
    const engine = buildLog();
    const log = engine.auditLog() as unknown as Array<{ state: string }>;
    log[1].state = "verified";
    const result = engine.verifyAuditIntegrity();
    expect(result.ok).toBe(false);
    expect(result.brokenAt).toBe(1);
  });

  it("detects a removed entry", () => {
    const engine = buildLog();
    const log = engine.auditLog() as unknown as Array<unknown>;
    log.splice(1, 1);
    expect(engine.verifyAuditIntegrity().ok).toBe(false);
  });

  it("records the session and device on every entry", () => {
    const engine = buildLog();
    for (const entry of engine.auditLog()) {
      expect(entry.sessionId).toBe("s1");
      expect(entry.deviceId).toBe("dev-1");
      expect(entry.commandId).toBe("bluetooth.gatt.read");
    }
  });

  it("scopes executions by session", () => {
    const engine = buildLog();
    expect(engine.listBySession("s1")).toHaveLength(1);
    expect(engine.listBySession("other")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Adapter boundaries — no simulated success
// ---------------------------------------------------------------------------
describe("adapter boundaries", () => {
  beforeEach(() => setNativeDeviceModuleForTesting(null));

  it("reports Bluetooth as unavailable when the native module is absent", async () => {
    const adapter = new BluetoothAdapter("android");
    const status = await adapter.status();
    expect(status.available).toBe(false);
    expect(status.implemented).toBe(false);
    expect(status.reason).toBe("ADAPTER_UNAVAILABLE");
  });

  it("returns an explicit failure from discover instead of an empty success", async () => {
    const adapter = new BluetoothAdapter("android");
    const result = await adapter.discover({ timeoutMs: 1000 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("NATIVE_MODULE_ABSENT");
  });

  it("reports USB as platform-unsupported on iOS", async () => {
    const status = await new UsbAdbAdapter("ios").status();
    expect(status.available).toBe(false);
    expect(status.reason).toBe("PLATFORM_UNSUPPORTED");
  });

  it("reports infrared as platform-unsupported on iOS", async () => {
    const status = await new InfraredAdapter("ios").status();
    expect(status.reason).toBe("PLATFORM_UNSUPPORTED");
  });

  it("reports the browser adapter as not implemented on every platform", async () => {
    for (const platform of ["android", "ios", "web"] as const) {
      const status = await new BrowserAdapter(platform).status();
      expect(status.available).toBe(false);
      expect(status.implemented).toBe(false);
      expect(status.reason).toBe("M0_7_NOT_IMPLEMENTED");
    }
  });

  it("never fabricates a device when discovery is unavailable", async () => {
    const service = new DeviceService({ platform: "android", now: () => NOW });
    const summary = await service.discover("bluetooth");
    expect(summary.discovered).toBe(0);
    expect(summary.registered).toBe(0);
    expect(service.registry.size).toBe(0);
  });

  it("surfaces a native module that reports hardware but no implementation", async () => {
    setNativeDeviceModuleForTesting({
      getAdapterStatus: async () => ({
        adapter: "bluetooth",
        platform: "android",
        available: true,
        implemented: false,
        reason: "M0_7_NOT_IMPLEMENTED",
        detail: "Hardware present, transport not implemented.",
        permissions: [],
      }),
      requestPermissions: async () => [],
      discover: async () => [],
      connect: async () => {
        throw new Error("not implemented");
      },
      disconnect: async () => undefined,
      getDiagnostics: async () => ({ counters: {}, notes: [] }),
    });
    const service = new DeviceService({ platform: "android", now: () => NOW });
    const summary = await service.discover("bluetooth");
    expect(summary.status.available).toBe(true);
    expect(summary.status.implemented).toBe(false);
    expect(summary.error).toBe("M0_7_NOT_IMPLEMENTED");
    expect(service.registry.size).toBe(0);
  });

  it("registers a device only when the adapter actually returns one", async () => {
    setNativeDeviceModuleForTesting({
      getAdapterStatus: async () => ({
        adapter: "bluetooth",
        platform: "android",
        available: true,
        implemented: true,
        reason: null,
        detail: "ok",
        permissions: [],
      }),
      requestPermissions: async () => [],
      discover: async () => [profile({ capabilities: [capability()] })],
      connect: async () => profile(),
      disconnect: async () => undefined,
      getDiagnostics: async () => ({ counters: {}, notes: [] }),
    });
    const service = new DeviceService({ platform: "android", now: () => NOW });
    const summary = await service.discover("bluetooth");
    expect(summary.discovered).toBe(1);
    expect(summary.registered).toBe(1);
    expect(service.registry.size).toBe(1);
  });

  it("counts a duplicate rather than registering it twice", async () => {
    setNativeDeviceModuleForTesting({
      getAdapterStatus: async () => ({
        adapter: "bluetooth",
        platform: "android",
        available: true,
        implemented: true,
        reason: null,
        detail: "ok",
        permissions: [],
      }),
      requestPermissions: async () => [],
      discover: async () => [profile(), profile({ deviceId: "dev-2" })],
      connect: async () => profile(),
      disconnect: async () => undefined,
      getDiagnostics: async () => ({ counters: {}, notes: [] }),
    });
    const service = new DeviceService({ platform: "android", now: () => NOW });
    const summary = await service.discover("bluetooth");
    expect(summary.discovered).toBe(2);
    expect(summary.registered).toBe(1);
    expect(summary.duplicates).toBe(1);
    expect(service.registry.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Service-level integration
// ---------------------------------------------------------------------------
describe("device service", () => {
  it("exposes all four adapter boundaries", () => {
    const service = new DeviceService({ platform: "android" });
    expect(service.adapterIds().sort()).toEqual(["bluetooth", "browser", "infrared", "usb-adb"]);
  });

  it("returns a snapshot with no fabricated devices", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW });
    const snapshot = service.snapshot();
    expect(snapshot.devices).toEqual([]);
    expect(snapshot.connected).toEqual([]);
    expect(snapshot.sessionId).toBeTruthy();
  });

  it("scopes command execution to the service session", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1", sessionId: "session-fixed" });
    service.registry.register(profile({ capabilities: [capability()] }));
    service.registerCommand(definition());
    const dispatched = service.dispatch({ deviceId: "dev-1", commandId: "bluetooth.gatt.read" });
    expect(dispatched.ok).toBe(true);
    if (dispatched.ok) expect(dispatched.execution.sessionId).toBe("session-fixed");
  });

  it("records a rejected dispatch as a terminal execution", () => {
    const service = new DeviceService({ platform: "android", now: () => NOW, newId: () => "req-1" });
    service.registry.register(profile());
    service.registerCommand(definition());
    const dispatched = service.dispatch({ deviceId: "dev-1", commandId: "bluetooth.gatt.read" });
    expect(dispatched.ok).toBe(false);
    expect(dispatched.execution.state).toBe("unsupported");
    expect(service.engine.auditLog()).toHaveLength(1);
  });

  it("tracks permission status set through the service", () => {
    const service = new DeviceService({ platform: "android" });
    expect(service.permissionStatus("android.permission.BLUETOOTH_CONNECT")).toBe("undetermined");
    service.setPermissionStatus("android.permission.BLUETOOTH_CONNECT", "granted");
    expect(service.permissionStatus("android.permission.BLUETOOTH_CONNECT")).toBe("granted");
  });
});
