/**
 * M0.7 — Command execution engine.
 *
 * Responsibilities, in order:
 *   1. Validate the request against the command definition (arguments, capabilities,
 *      permissions, confirmation).
 *   2. Drive the lifecycle through the legal transition table only.
 *   3. Record every transition in a tamper-evident audit log.
 *
 * The engine never performs I/O. Adapters report transitions into it, which keeps
 * the state machine testable without a device and makes it impossible for a UI
 * layer to declare success on its own.
 */
import {
  canTransition,
  isTerminalCommandState,
  type ArgumentField,
  type CapabilityLookup,
  type CommandDefinition,
  type CommandError,
  type CommandExecution,
  type CommandRequest,
  type CommandState,
  type CommandTransition,
  type CommandValidation,
} from "./command";
import type { PermissionId, PermissionStatus } from "./types";

export type PermissionLookup = (permission: PermissionId) => PermissionStatus;

export type EngineOptions = {
  capabilities: CapabilityLookup;
  permissions: PermissionLookup;
  /** Injected clock so tests are deterministic. */
  now?: () => number;
  /** Injected id generator so tests are deterministic. */
  newId?: () => string;
};

const DEFAULT_NOW = () => Date.now();
const DEFAULT_ID = () => {
  const cryptoRef = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID();
  return `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

/** Validate one argument value against its field definition. */
export function validateArgument(field: ArgumentField, value: unknown): string | null {
  if (value === undefined || value === null) {
    return field.required ? `Argument "${field.name}" is required.` : null;
  }
  switch (field.type) {
    case "string": {
      if (typeof value !== "string") return `Argument "${field.name}" must be a string.`;
      if (field.maxLength !== undefined && value.length > field.maxLength) return `Argument "${field.name}" exceeds ${field.maxLength} characters.`;
      if (field.forbiddenPattern && new RegExp(field.forbiddenPattern).test(value)) return `Argument "${field.name}" contains a forbidden sequence.`;
      return null;
    }
    case "bytes": {
      if (typeof value !== "string") return `Argument "${field.name}" must be a base64 string.`;
      if (field.maxLength !== undefined && value.length > field.maxLength) return `Argument "${field.name}" exceeds ${field.maxLength} bytes.`;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return `Argument "${field.name}" is not valid base64.`;
      return null;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return `Argument "${field.name}" must be a finite number.`;
      if (field.min !== undefined && value < field.min) return `Argument "${field.name}" is below ${field.min}.`;
      if (field.max !== undefined && value > field.max) return `Argument "${field.name}" is above ${field.max}.`;
      return null;
    }
    case "boolean": {
      if (typeof value !== "boolean") return `Argument "${field.name}" must be a boolean.`;
      return null;
    }
    case "enum": {
      if (typeof value !== "string") return `Argument "${field.name}" must be a string.`;
      if (field.values && !field.values.includes(value)) return `Argument "${field.name}" must be one of: ${field.values.join(", ")}.`;
      return null;
    }
    default:
      return `Argument "${field.name}" has an unknown type.`;
  }
}

/** Validate all arguments, returning the first failure. */
export function validateArguments(fields: ArgumentField[], args: Record<string, unknown>): string | null {
  for (const field of fields) {
    const error = validateArgument(field, args[field.name]);
    if (error) return error;
  }
  const known = new Set(fields.map((field) => field.name));
  for (const key of Object.keys(args)) {
    if (!known.has(key)) return `Unknown argument "${key}".`;
  }
  return null;
}

export class CommandEngine {
  private readonly executions = new Map<string, CommandExecution>();
  private readonly definitions = new Map<string, CommandDefinition>();
  private readonly audit: AuditEntry[] = [];
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? DEFAULT_NOW;
    this.newId = options.newId ?? DEFAULT_ID;
  }

  registerCommand(definition: CommandDefinition): void {
    this.definitions.set(definition.commandId, definition);
  }

  getDefinition(commandId: string): CommandDefinition | null {
    return this.definitions.get(commandId) ?? null;
  }

  /**
   * Validate a request without executing it. Returns either a normalized request
   * or the terminal state the request must be recorded in.
   */
  validate(input: {
    deviceId: string;
    commandId: string;
    args?: Record<string, unknown>;
    sessionId: string;
    confirmed?: boolean;
  }): CommandValidation {
    const definition = this.definitions.get(input.commandId);
    if (!definition) {
      return {
        ok: false,
        state: "unsupported",
        error: { code: "COMMAND_UNKNOWN", message: `Command "${input.commandId}" is not registered.`, retryable: false },
      };
    }

    if (!definition.implemented) {
      return {
        ok: false,
        state: "unsupported",
        error: {
          code: "COMMAND_NOT_IMPLEMENTED",
          message: `Command "${input.commandId}" is registered but has no implementation in this build.`,
          retryable: false,
        },
      };
    }

    // Capability gate: every required capability must be present on the device.
    const missing = definition.requiredCapabilities.filter(
      (capabilityId) => !this.options.capabilities.hasCapability(input.deviceId, capabilityId),
    );
    if (missing.length > 0) {
      return {
        ok: false,
        state: "unsupported",
        error: {
          code: "CAPABILITY_MISSING",
          message: `Device does not expose required capability: ${missing.join(", ")}.`,
          retryable: false,
          detail: missing.join(","),
        },
      };
    }

    // Permission gate.
    for (const requirement of definition.requiredPermissions) {
      if (!requirement.required) continue;
      const status = this.options.permissions(requirement.id);
      if (status !== "granted") {
        return {
          ok: false,
          state: "permission-denied",
          error: {
            code: "PERMISSION_DENIED",
            message: `Permission "${requirement.id}" is ${status}.`,
            retryable: status === "undetermined",
            detail: requirement.rationale,
          },
        };
      }
    }

    // Confirmation gate for destructive operations.
    if ((definition.destructive || definition.requiresConfirmation) && !input.confirmed) {
      return {
        ok: false,
        state: "rejected",
        error: {
          code: "CONFIRMATION_REQUIRED",
          message: `Command "${input.commandId}" is destructive and requires explicit confirmation.`,
          retryable: true,
        },
      };
    }

    const args = input.args ?? {};
    const argumentError = validateArguments(definition.argumentSchema, args);
    if (argumentError) {
      return {
        ok: false,
        state: "rejected",
        error: { code: "INVALID_ARGUMENTS", message: argumentError, retryable: true },
      };
    }

    return {
      ok: true,
      request: {
        requestId: this.newId(),
        deviceId: input.deviceId,
        commandId: input.commandId,
        args,
        sessionId: input.sessionId,
        requestedAt: this.now(),
        confirmed: Boolean(input.confirmed),
      },
    };
  }

  /** Create an execution record in `accepted`, or a terminal record on rejection. */
  accept(request: CommandRequest): CommandExecution {
    const at = this.now();
    const execution: CommandExecution = {
      requestId: request.requestId,
      deviceId: request.deviceId,
      commandId: request.commandId,
      sessionId: request.sessionId,
      state: "accepted",
      createdAt: at,
      updatedAt: at,
      transitions: [{ from: null, to: "accepted", at, actor: "system" }],
      result: null,
      error: null,
      verification: "unverified",
      checkedCapabilities: this.definitions.get(request.commandId)?.requiredCapabilities ?? [],
      checkedPermissions: (this.definitions.get(request.commandId)?.requiredPermissions ?? []).map((item) => item.id),
    };
    this.executions.set(request.requestId, execution);
    this.record({ requestId: request.requestId, deviceId: request.deviceId, commandId: request.commandId, sessionId: request.sessionId, state: "accepted", at });
    return execution;
  }

  /** Record a rejected/unsupported/permission-denied request without executing it. */
  recordRejection(input: {
    deviceId: string;
    commandId: string;
    sessionId: string;
    state: Extract<CommandState, "unsupported" | "permission-denied" | "rejected">;
    error: CommandError;
  }): CommandExecution {
    const at = this.now();
    const requestId = this.newId();
    const execution: CommandExecution = {
      requestId,
      deviceId: input.deviceId,
      commandId: input.commandId,
      sessionId: input.sessionId,
      state: input.state,
      createdAt: at,
      updatedAt: at,
      transitions: [{ from: null, to: input.state, at, actor: "system", note: input.error.code }],
      result: null,
      error: input.error,
      verification: "failed",
      checkedCapabilities: [],
      checkedPermissions: [],
    };
    this.executions.set(requestId, execution);
    this.record({ requestId, deviceId: input.deviceId, commandId: input.commandId, sessionId: input.sessionId, state: input.state, at, code: input.error.code });
    return execution;
  }

  /**
   * Advance an execution. Refuses illegal transitions, which is what prevents a
   * caller from jumping from `accepted` straight to `verified`.
   */
  transition(
    requestId: string,
    to: CommandState,
    actor: CommandTransition["actor"],
    detail?: { note?: string; error?: CommandError; result?: CommandExecution["result"] },
  ): { ok: true; execution: CommandExecution } | { ok: false; code: string; message: string } {
    const execution = this.executions.get(requestId);
    if (!execution) return { ok: false, code: "UNKNOWN_REQUEST", message: `Request "${requestId}" is not tracked.` };
    if (isTerminalCommandState(execution.state)) {
      return { ok: false, code: "TERMINAL_STATE", message: `Request "${requestId}" is already ${execution.state}.` };
    }
    if (!canTransition(execution.state, to)) {
      return { ok: false, code: "ILLEGAL_TRANSITION", message: `Cannot move "${requestId}" from ${execution.state} to ${to}.` };
    }

    const at = this.now();
    const next: CommandExecution = {
      ...execution,
      state: to,
      updatedAt: at,
      transitions: [...execution.transitions, { from: execution.state, to, at, actor, note: detail?.note }],
      error: detail?.error ?? execution.error,
      result: detail?.result ?? execution.result,
      verification: to === "verified" ? "verified" : to === "failed" || to === "connection-lost" ? "failed" : execution.verification,
    };
    this.executions.set(requestId, next);
    this.record({ requestId, deviceId: next.deviceId, commandId: next.commandId, sessionId: next.sessionId, state: to, at, code: detail?.error?.code });
    return { ok: true, execution: next };
  }

  get(requestId: string): CommandExecution | null {
    return this.executions.get(requestId) ?? null;
  }

  list(): CommandExecution[] {
    return [...this.executions.values()];
  }

  listBySession(sessionId: string): CommandExecution[] {
    return this.list().filter((execution) => execution.sessionId === sessionId);
  }

  /** Audit log, newest last. */
  auditLog(): readonly AuditEntry[] {
    return this.audit;
  }

  /** Verify the audit log has not been tampered with. */
  verifyAuditIntegrity(): { ok: boolean; brokenAt: number | null } {
    let previous = GENESIS_HASH;
    for (let index = 0; index < this.audit.length; index += 1) {
      const entry = this.audit[index];
      if (entry.previousHash !== previous) return { ok: false, brokenAt: index };
      const expected = hashEntry(entry, previous);
      if (entry.hash !== expected) return { ok: false, brokenAt: index };
      previous = entry.hash;
    }
    return { ok: true, brokenAt: null };
  }

  private record(input: {
    requestId: string;
    deviceId: string;
    commandId: string;
    sessionId: string;
    state: CommandState;
    at: number;
    code?: string;
  }): void {
    const previousHash = this.audit.length === 0 ? GENESIS_HASH : this.audit[this.audit.length - 1].hash;
    const entry: AuditEntry = {
      sequence: this.audit.length,
      requestId: input.requestId,
      deviceId: input.deviceId,
      commandId: input.commandId,
      sessionId: input.sessionId,
      state: input.state,
      at: input.at,
      code: input.code,
      previousHash,
      hash: "",
    };
    entry.hash = hashEntry(entry, previousHash);
    this.audit.push(entry);
  }
}

export type AuditEntry = {
  sequence: number;
  requestId: string;
  deviceId: string;
  commandId: string;
  sessionId: string;
  state: CommandState;
  at: number;
  code?: string;
  previousHash: string;
  hash: string;
};

export const GENESIS_HASH = "0".repeat(64);

/**
 * Deterministic, dependency-free hash over the audit entry.
 *
 * This is a tamper-evidence chain, not a cryptographic signature: it detects
 * accidental or naive modification of the log. A production deployment should
 * replace it with HMAC-SHA256 keyed by a device-held secret.
 */
export function hashEntry(entry: Omit<AuditEntry, "hash">, previousHash: string): string {
  const payload = [
    entry.sequence,
    entry.requestId,
    entry.deviceId,
    entry.commandId,
    entry.sessionId,
    entry.state,
    entry.at,
    entry.code ?? "",
    previousHash,
  ].join("|");
  return fnv1a64(payload);
}

/** 64-bit FNV-1a rendered as 16 hex chars, doubled for a 64-char chain value. */
export function fnv1a64(value: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  const hex = hash.toString(16).padStart(16, "0");
  return hex + hex + hex + hex;
}
