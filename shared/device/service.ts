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

export class DeviceService {
  readonly registry = new DeviceRegistry();
  readonly engine: CommandEngine;
  private readonly adapters = new Map<AdapterId, DeviceAdapter>();
  private readonly permissionState = new Map<PermissionId, PermissionStatus>();
  private readonly sessionId: string;
  private readonly now: () => number;

  constructor(options: DeviceServiceOptions = {}) {
    const platform = options.platform ?? "unknown";
    const provided = options.adapters ?? [
      new BluetoothAdapter(platform),
      new UsbAdbAdapter(platform),
      new InfraredAdapter(platform),
      new BrowserAdapter(platform),
    ];
    for (const adapter of provided) this.adapters.set(adapter.id, adapter);

    this.now = options.now ?? (() => Date.now());
    this.sessionId = options.sessionId ?? `session-${this.now()}`;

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
