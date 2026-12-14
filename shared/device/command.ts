/**
 * M0.7 — Shared command execution contract.
 *
 * The lifecycle below is the whole point of this file: a command is never
 * "successful" because a button was pressed. Each state is reached only by an
 * explicit transition backed by evidence, and `verified` is the only state that
 * may be presented to the user as a completed device operation.
 */
import type {
  AdapterId,
  DeviceCapability,
  PermissionId,
  PermissionRequirement,
  ProtocolId,
  VerificationState,
} from "./types";

/**
 * Command lifecycle.
 *
 *   accepted → transmitted → acknowledged → verified
 *
 * Terminal failure states: unsupported, permission-denied, connection-lost,
 * failed, rejected, expired.
 */
export type CommandState =
  | "accepted"
  | "transmitted"
  | "acknowledged"
  | "verified"
  | "unsupported"
  | "permission-denied"
  | "connection-lost"
  | "failed"
  | "rejected"
  | "expired";

export const COMMAND_STATES: readonly CommandState[] = [
  "accepted",
  "transmitted",
  "acknowledged",
  "verified",
  "unsupported",
  "permission-denied",
  "connection-lost",
  "failed",
  "rejected",
  "expired",
];

/** States from which no further transition is possible. */
export const TERMINAL_COMMAND_STATES: readonly CommandState[] = [
  "verified",
  "unsupported",
  "permission-denied",
  "connection-lost",
  "failed",
  "rejected",
  "expired",
];

/**
 * Legal forward transitions. Anything not listed is refused by the state machine,
 * which is what stops a UI from jumping straight to `verified`.
 *
 * M0.7.2 note: a command that has been transmitted can still be refused by the
 * platform — a permission revoked between dispatch and execution, or a
 * characteristic the platform itself rejects. Those are terminal failures from
 * `transmitted`, not from `accepted`, so they are listed here. `verified` is
 * still reachable only through `acknowledged`: the platform must have said it
 * carried the operation out before the result can be called verified.
 */
export const COMMAND_TRANSITIONS: Readonly<Record<CommandState, readonly CommandState[]>> = {
  accepted: ["transmitted", "unsupported", "permission-denied", "rejected", "expired", "connection-lost", "failed"],
  transmitted: ["acknowledged", "unsupported", "permission-denied", "connection-lost", "failed", "expired"],
  acknowledged: ["verified", "failed", "connection-lost", "expired"],
  verified: [],
  unsupported: [],
  "permission-denied": [],
  "connection-lost": [],
  failed: [],
  rejected: [],
  expired: [],
};

/** A command definition registered against a capability. */
export type CommandDefinition = {
  /** Stable dotted id, e.g. `bluetooth.gatt.read`. */
  commandId: string;
  label: string;
  adapter: AdapterId;
  protocol: ProtocolId;
  /** Capability ids that must all be present on the device before dispatch. */
  requiredCapabilities: string[];
  /** Permissions that must be granted before dispatch. */
  requiredPermissions: PermissionRequirement[];
  /** Argument schema, validated before the command leaves the JS layer. */
  argumentSchema: ArgumentField[];
  /** True when the command can change device state irreversibly. */
  destructive: boolean;
  /** True when the UI must obtain explicit confirmation before dispatch. */
  requiresConfirmation: boolean;
  /** True when M0.7 registers the contract but has no implementation. */
  implemented: boolean;
};

export type ArgumentFieldType = "string" | "number" | "boolean" | "bytes" | "enum";

export type ArgumentField = {
  name: string;
  type: ArgumentFieldType;
  required: boolean;
  /** For `enum` only. */
  values?: string[];
  /** Maximum length for `string` / `bytes`. */
  maxLength?: number;
  /** Inclusive numeric bounds. */
  min?: number;
  max?: number;
  /** Reject values matching this pattern (defence against injection). */
  forbiddenPattern?: string;
};

/** A validated command request. */
export type CommandRequest = {
  /** Client-generated id, unique per dispatch. */
  requestId: string;
  deviceId: string;
  commandId: string;
  /** Validated, normalized arguments. */
  args: Record<string, unknown>;
  /** Session that owns this execution. */
  sessionId: string;
  /** Epoch ms the request was created. */
  requestedAt: number;
  /** True when the user explicitly confirmed a destructive operation. */
  confirmed: boolean;
};

/** Error information attached to a failed command. */
export type CommandError = {
  code: string;
  message: string;
  /** True when retrying the same request could plausibly succeed. */
  retryable: boolean;
  /** Adapter-reported detail. Never contains credentials. */
  detail?: string;
};

/** One recorded lifecycle transition. */
export type CommandTransition = {
  from: CommandState | null;
  to: CommandState;
  at: number;
  /** What produced the transition: `ui`, `adapter`, `verifier`, `system`. */
  actor: "ui" | "adapter" | "verifier" | "system";
  note?: string;
};

/** The full record of a command execution. */
export type CommandExecution = {
  requestId: string;
  deviceId: string;
  commandId: string;
  sessionId: string;
  state: CommandState;
  /** Epoch ms. */
  createdAt: number;
  updatedAt: number;
  /** Ordered transition history. */
  transitions: CommandTransition[];
  /** Result payload, only present once `verified`. */
  result: CommandResult | null;
  error: CommandError | null;
  verification: VerificationState;
  /** Capabilities the device was checked against at dispatch time. */
  checkedCapabilities: string[];
  /** Permissions the device was checked against at dispatch time. */
  checkedPermissions: PermissionId[];
};

export type CommandResult = {
  /** Protocol-native response, already sanitized. */
  payload: Record<string, unknown>;
  /** Evidence that the device state actually changed as requested. */
  evidence: string;
  verifiedAt: number;
};

/** Outcome of validating a request before dispatch. */
export type CommandValidation =
  | { ok: true; request: CommandRequest }
  | { ok: false; state: Extract<CommandState, "unsupported" | "permission-denied" | "rejected">; error: CommandError };

/** Capability lookup used by the validator; kept narrow so it is trivially testable. */
export type CapabilityLookup = {
  hasCapability: (deviceId: string, capabilityId: string) => boolean;
  getCapabilities: (deviceId: string) => DeviceCapability[];
};

export function isTerminalCommandState(state: CommandState): boolean {
  return TERMINAL_COMMAND_STATES.includes(state);
}

export function canTransition(from: CommandState, to: CommandState): boolean {
  return COMMAND_TRANSITIONS[from].includes(to);
}
