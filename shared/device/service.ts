/**
 * M0.7 — Device service.
 *
 * The single entry point the UI talks to. It owns the adapter set, the registry
 * and the command engine, and it is the only place that decides whether a
 * capability claim is allowed to enter the registry.
 *
 * Everything here is injectable so the whole service can be exercised in tests
 * without a device, a native module or a network.
 */
import { CommandEngine, type PermissionLookup } from "./engine";
import { DeviceRegistry, createCapability } from "./registry";
import type { DeviceAdapter } from "./adapters/types";
import { BluetoothAdapter } from "./adapters/bluetooth";
import { UsbAdbAdapter } from "./adapters/usb-adb";
import { InfraredAdapter } from "./adapters/infrared";
import { BrowserAdapter } from "./adapters/browser";
import type {
  AdapterId,
  AdapterResult,
  AdapterStatus,
  DeviceCapability,
  DeviceProfile,
  PermissionId,
  PermissionReport,
  PermissionStatus,
  PlatformId,
} from "./types";
import { adapterFail } from "./types";
import type { CommandDefinition, CommandExecution, CommandState } from "./command";
import {
  planGattCommand,
  terminalStateForOutcome,
  type GattCommandOutcome,
  type GattOperation,
} from "./gatt-command";

export type DeviceServiceOptions = {
  platform?: PlatformId;
  adapters?: DeviceAdapter[];
  now?: () => number;
  newId?: () => string;
  /** Session id used to scope command execution. */
  sessionId?: string;
};

export type DiscoverySummary = {
  adapter: AdapterId;
  status: AdapterStatus;
  discovered: number;
  registered: number;
  duplicates: number;
  error: string | null;
};

/**
 * M0.7.2 — the result of one GATT execution attempt.
 *
 * `ok` is true only when the command reached `verified`. `outcome` carries the
 * raw native result so the Device Center can show what the platform actually
 * said, including on the failure paths.
 */
export type GattExecutionReport = {
  ok: boolean;
  execution: CommandExecution;
  outcome: GattCommandOutcome | null;
};

export class DeviceService {
  readonly registry = new DeviceRegistry();
  readonly engine: CommandEngine;
  private readonly adapters = new Map<AdapterId, DeviceAdapter>();
  private readonly permissionState = new Map<PermissionId, PermissionStatus>();
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly platform: PlatformId;

  constructor(options: DeviceServiceOptions = {}) {
    const platform = options.platform ?? "unknown";
    this.platform = platform;
    const provided = options.adapters ?? [
      new BluetoothAdapter(platform),
      new UsbAdbAdapter(platform),
      new InfraredAdapter(platform),
      new BrowserAdapter(platform),
    ];
    for (const adapter of provided) this.adapters.set(adapter.id, adapter);

    this.now = options.now ?? (() => Date.now());
    this.sessionId = options.sessionId ?? `session-${this.now()}`;
    this.idFactory = options.newId ?? (() => `gatt-${this.now()}-${Math.random().toString(36).slice(2, 10)}`);

    const permissions: PermissionLookup = (permission) => this.permissionState.get(permission) ?? "undetermined";
    this.engine = new CommandEngine({
      capabilities: this.registry,
      permissions,
      now: this.now,
      newId: options.newId,
    });
  }

  get session(): string {
    return this.sessionId;
  }

  adapter(id: AdapterId): DeviceAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  adapterIds(): AdapterId[] {
    return [...this.adapters.keys()];
  }

  /** Probe every adapter. Never assumes availability. */
  async adapterStatuses(): Promise<AdapterStatus[]> {
    const results: AdapterStatus[] = [];
    for (const adapter of this.adapters.values()) {
      results.push(await adapter.status());
    }
    return results;
  }

  async requestPermissions(adapterId: AdapterId, permissions: PermissionId[]): Promise<AdapterResult<PermissionReport[]>> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) return adapterFail("ADAPTER_UNAVAILABLE", "UNKNOWN_ADAPTER", `No adapter registered for "${adapterId}".`);
    const result = await adapter.requestPermissions(permissions);
    if (result.ok) {
      for (const report of result.value) this.permissionState.set(report.id, report.status);
    }
    return result;
  }

  /** Test seam: set a permission status without a platform round trip. */
  setPermissionStatus(permission: PermissionId, status: PermissionStatus): void {
    this.permissionState.set(permission, status);
  }

  permissionStatus(permission: PermissionId): PermissionStatus {
    return this.permissionState.get(permission) ?? "undetermined";
  }

  /**
   * Run discovery on one adapter and register what was actually found.
   *
   * A profile returned by an adapter is only registered if it passes registry
   * validation. Anything the adapter cannot substantiate is dropped and counted,
   * never silently accepted.
   */
  async discover(adapterId: AdapterId, timeoutMs = 10_000): Promise<DiscoverySummary> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) {
      return {
        adapter: adapterId,
        status: {
          adapter: adapterId,
          platform: "unknown",
          available: false,
          implemented: false,
          reason: "ADAPTER_UNAVAILABLE",
          detail: `No adapter registered for "${adapterId}".`,
          permissions: [],
        },
        discovered: 0,
        registered: 0,
        duplicates: 0,
        error: "UNKNOWN_ADAPTER",
      };
    }

    const status = await adapter.status();
    if (!status.available || !status.implemented) {
      return { adapter: adapterId, status, discovered: 0, registered: 0, duplicates: 0, error: status.reason };
    }

    const result = await adapter.discover({ timeoutMs });
    if (!result.ok) {
      return { adapter: adapterId, status, discovered: 0, registered: 0, duplicates: 0, error: result.code };
    }

    let registered = 0;
    let duplicates = 0;
    for (const profile of result.value) {
      const outcome = this.registry.register({ ...profile, lastDiscoveredAt: profile.lastDiscoveredAt ?? this.now() });
      if (outcome.ok) registered += 1;
      else if (outcome.code === "DUPLICATE_DEVICE") duplicates += 1;
    }

    return { adapter: adapterId, status, discovered: result.value.length, registered, duplicates, error: null };
  }

  async connect(adapterId: AdapterId, deviceId: string): Promise<AdapterResult<DeviceProfile>> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) return adapterFail("ADAPTER_UNAVAILABLE", "UNKNOWN_ADAPTER", `No adapter registered for "${adapterId}".`);
    const result = await adapter.connect({ deviceId, sessionId: this.sessionId });
    if (result.ok) {
      this.registry.register(result.value);
      this.registry.setConnectionState(deviceId, "connected");
    }
    return result;
  }

  async disconnect(adapterId: AdapterId, deviceId: string): Promise<AdapterResult<void>> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) return adapterFail("ADAPTER_UNAVAILABLE", "UNKNOWN_ADAPTER", `No adapter registered for "${adapterId}".`);
    const result = await adapter.disconnect(deviceId);
    if (result.ok) this.registry.setConnectionState(deviceId, "disconnected");
    return result;
  }

  /**
   * Register a capability that came from a real source.
   *
   * This is the only sanctioned way for a capability to enter the registry, and it
   * requires provenance plus evidence. There is no `assumeCapability` helper by
   * design.
   */
  registerCapability(input: {
    deviceId: string;
    id: string;
    label: string;
    adapter: AdapterId;
    protocol: DeviceCapability["protocol"];
    provenance: DeviceCapability["provenance"];
    reference: string;
    destructive?: boolean;
  }): { ok: boolean; code?: string; message?: string } {
    const capability = createCapability({
      id: input.id,
      label: input.label,
      adapter: input.adapter,
      protocol: input.protocol,
      provenance: input.provenance,
      reference: input.reference,
      observedAt: this.now(),
      destructive: input.destructive,
    });
    const result = this.registry.addCapability(input.deviceId, capability);
    return result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message };
  }

  registerCommand(definition: CommandDefinition): void {
    this.engine.registerCommand(definition);
  }

  /**
   * Dispatch a command.
   *
   * Validation failures are recorded as terminal executions so the audit log shows
   * the attempt. A validated command is accepted and left in `accepted` — the
   * adapter must then report `transmitted`, `acknowledged` and finally `verified`.
   * Nothing in this method can produce `verified`.
   */
  dispatch(input: {
    deviceId: string;
    commandId: string;
    args?: Record<string, unknown>;
    confirmed?: boolean;
  }): { ok: true; execution: CommandExecution } | { ok: false; execution: CommandExecution } {
    const validation = this.engine.validate({
      deviceId: input.deviceId,
      commandId: input.commandId,
      args: input.args,
      sessionId: this.sessionId,
      confirmed: input.confirmed,
    });

    if (!validation.ok) {
      const execution = this.engine.recordRejection({
        deviceId: input.deviceId,
        commandId: input.commandId,
        sessionId: this.sessionId,
        state: validation.state,
        error: validation.error,
      });
      return { ok: false, execution };
    }

    const execution = this.engine.accept(validation.request);
    return { ok: true, execution };
  }

  /** Adapter-reported progress. Refuses illegal transitions. */
  reportState(requestId: string, state: CommandState, detail?: { note?: string; evidence?: string; payload?: Record<string, unknown> }) {
    if (state === "verified") {
      if (!detail?.evidence) {
        return { ok: false as const, code: "EVIDENCE_REQUIRED", message: "A command cannot be verified without evidence of the state change." };
      }
      return this.engine.transition(requestId, "verified", "verifier", {
        note: detail.note,
        result: { payload: detail.payload ?? {}, evidence: detail.evidence, verifiedAt: this.now() },
      });
    }
    return this.engine.transition(requestId, state, "adapter", { note: detail?.note });
  }

  /**
   * M0.7.2 — execute one GATT operation end to end.
   *
   * The order is deliberate and is the whole point of the method:
   *
   *   1. Plan against discovered evidence. A refusal is recorded in the audit
   *      log as a terminal execution, so a refused attempt is visible.
   *   2. Accept, then mark `transmitted` — the request has left the JS layer.
   *   3. Hand the operation to the native adapter.
   *   4. Map the native outcome onto a terminal state. `verified` is reachable
   *      only when the platform acknowledged the operation *and* supplied
   *      evidence; a read must also carry the value it read.
   *
   * Nothing in this method can produce `verified` on its own. If the native
   * layer is absent, the result is `unsupported`; if it throws, `failed`.
   */
  async executeGatt(input: {
    deviceId: string;
    operation: GattOperation;
    serviceUuid: string;
    characteristicUuid: string;
    value?: string | null;
    confirmed?: boolean;
    timeoutMs?: number;
  }): Promise<GattExecutionReport> {
    const requestId = this.newRequestId();
    const profile = this.registry.get(input.deviceId);

    const plan = planGattCommand({
      profile,
      deviceId: input.deviceId,
      sessionId: this.sessionId,
      operation: input.operation,
      serviceUuid: input.serviceUuid,
      characteristicUuid: input.characteristicUuid,
      value: input.value ?? null,
      confirmed: input.confirmed,
      requestId,
      now: this.now(),
    });

    if (!plan.ok) {
      const execution = this.engine.recordRejection({
        deviceId: input.deviceId,
        commandId: `bluetooth.gatt.${input.operation}`,
        sessionId: this.sessionId,
        state: plan.refusal.state,
        error: {
          code: plan.refusal.code,
          message: plan.refusal.message,
          retryable: plan.refusal.retryable,
        },
      });
      return { ok: false, execution, outcome: null };
    }

    // Permission gate. Only an explicit denial blocks here: the native layer is
    // the authority on the platform's real grant state and reports
    // `permission-denied` itself, so an `undetermined` status must not be
    // turned into a refusal the platform never made.
    const requiredPermission: PermissionId =
      this.platform === "ios" ? "ios.bluetooth.always" : "android.permission.BLUETOOTH_CONNECT";
    if (this.permissionStatus(requiredPermission) === "denied") {
      const execution = this.engine.recordRejection({
        deviceId: input.deviceId,
        commandId: `bluetooth.gatt.${input.operation}`,
        sessionId: this.sessionId,
        state: "permission-denied",
        error: {
          code: "PERMISSION_DENIED",
          message: `Permission "${requiredPermission}" was denied, so the ${input.operation} was not attempted.`,
          retryable: true,
        },
      });
      return { ok: false, execution, outcome: null };
    }

    const execution = this.engine.accept({
      requestId: plan.request.requestId,
      deviceId: plan.request.deviceId,
      commandId: `bluetooth.gatt.${input.operation}`,
      args: {
        serviceId: plan.request.serviceUuid,
        characteristicId: plan.request.characteristicUuid,
        ...(plan.request.value !== null ? { value: plan.request.value } : {}),
      },
      sessionId: plan.request.sessionId,
      requestedAt: plan.request.requestedAt,
      confirmed: plan.request.confirmed,
    });

    // The request has left the JS layer. From here the adapter owns the outcome.
    this.engine.transition(execution.requestId, "transmitted", "adapter", {
      note: `Dispatched to the bluetooth adapter (${plan.evidence}).`,
    });

    const adapter = this.adapters.get("bluetooth");
    if (!adapter || typeof (adapter as BluetoothAdapter).executeGatt !== "function") {
      const failed = this.engine.transition(execution.requestId, "unsupported", "adapter", {
        error: {
          code: "ADAPTER_UNAVAILABLE",
          message: "No Bluetooth adapter with GATT execution is registered in this build.",
          retryable: false,
        },
      });
      return { ok: false, execution: failed.ok ? failed.execution : execution, outcome: null };
    }

    const result = await (adapter as BluetoothAdapter).executeGatt({
      deviceId: input.deviceId,
      operation: input.operation,
      serviceUuid: plan.request.serviceUuid,
      characteristicUuid: plan.request.characteristicUuid,
      value: plan.request.value,
      timeoutMs: input.timeoutMs,
    });

    if (!result.ok) {
      const failed = this.engine.transition(execution.requestId, "failed", "adapter", {
        error: { code: result.code, message: result.message, retryable: false },
      });
      return { ok: false, execution: failed.ok ? failed.execution : execution, outcome: null };
    }

    const outcome = result.value;
    const terminal = terminalStateForOutcome(outcome, input.operation);

    if (terminal.state === "verified") {
      // The platform acknowledged the operation. That is a distinct lifecycle
      // step from verification, and the state machine requires it: a result
      // cannot jump from `transmitted` to `verified`.
      const acknowledged = this.engine.transition(execution.requestId, "acknowledged", "adapter", {
        note: outcome.detail,
      });
      if (!acknowledged.ok) {
        // The transition was refused; the execution stays where it was.
        return { ok: false, execution, outcome };
      }

      const verified = this.engine.transition(execution.requestId, "verified", "verifier", {
        note: terminal.message,
        result: {
          payload: {
            operation: input.operation,
            serviceId: plan.request.serviceUuid,
            characteristicId: plan.request.characteristicUuid,
            ...(outcome.value !== null ? { value: outcome.value } : {}),
          },
          evidence: outcome.evidence ?? plan.evidence,
          verifiedAt: this.now(),
        },
      });
      return { ok: true, execution: verified.ok ? verified.execution : acknowledged.execution, outcome };
    }

    const failed = this.engine.transition(execution.requestId, terminal.state, "adapter", {
      error: { code: terminal.code, message: terminal.message, retryable: terminal.state === "connection-lost" },
    });
    return { ok: false, execution: failed.ok ? failed.execution : execution, outcome };
  }

  /** Test seam: inject a deterministic request id generator. */
  private newRequestId(): string {
    return this.idFactory();
  }

  /** Device Center view model. Contains no fabricated entries. */
  snapshot(): {
    devices: DeviceProfile[];
    connected: DeviceProfile[];
    adapters: AdapterStatus[];
    sessionId: string;
  } {
    return {
      devices: this.registry.list(),
      connected: this.registry.listConnected(),
      adapters: [],
      sessionId: this.sessionId,
    };
  }
}
