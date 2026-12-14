/**
 * M0.7.2 — GATT command execution contract.
 *
 * M0.7.1 discovered services and characteristics. This file turns that evidence
 * into executable operations, and it is where the anti-invention rule is
 * enforced at the command layer:
 *
 *   A read is only executable if a discovered characteristic actually reported
 *   the `read` property. A write is only executable if it reported `write`,
 *   `write-no-response` or `authenticated-signed-writes`. A subscribe is only
 *   executable if it reported `notify` or `indicate`.
 *
 * The device profile is the only source of truth. There is no path here that
 * consults a hard-coded table of "known devices", and no path that assumes a
 * characteristic supports an operation because the operation is common.
 *
 * The second rule is the lifecycle. A native call that returns without throwing
 * is not a success: the platform must report that it acknowledged the operation,
 * and a read must carry the value it actually read. `verified` is reachable only
 * with evidence.
 */
import type { DeviceProfile, DiscoveredCharacteristic, DiscoveredService } from "./types";
import { normalizeUuid } from "./gatt";

/** The GATT operations this milestone can execute. */
export type GattOperation = "read" | "write" | "subscribe" | "unsubscribe";

export const GATT_OPERATIONS: readonly GattOperation[] = ["read", "write", "subscribe", "unsubscribe"];

/**
 * The capability each operation requires.
 *
 * `unsubscribe` deliberately shares `subscribe`'s capability: a device that can
 * be subscribed to can be unsubscribed from, and inventing a separate capability
 * would let a device claim one without the other.
 */
export function capabilityForOperation(operation: GattOperation): string {
  switch (operation) {
    case "read":
      return "bluetooth.gatt.read";
    case "write":
      return "bluetooth.gatt.write";
    case "subscribe":
    case "unsubscribe":
      return "bluetooth.gatt.subscribe";
  }
}

/**
 * The characteristic properties that justify each operation.
 *
 * This is the mapping the planner checks against the *discovered* properties.
 * It is intentionally the inverse of `capabilityForProperty` in `gatt.ts`, and
 * the two are asserted to agree in the test suite.
 */
export function propertiesForOperation(operation: GattOperation): string[] {
  switch (operation) {
    case "read":
      return ["read"];
    case "write":
      return ["write", "write-no-response", "authenticated-signed-writes"];
    case "subscribe":
    case "unsubscribe":
      return ["notify", "indicate"];
  }
}

/** True when the discovered characteristic actually reported a property that permits the operation. */
export function characteristicSupports(characteristic: DiscoveredCharacteristic, operation: GattOperation): boolean {
  const allowed = propertiesForOperation(operation);
  return characteristic.properties.some((property) => allowed.includes(property));
}

/** Find a discovered service by UUID, tolerating short/long form differences. */
export function findService(profile: DeviceProfile, serviceUuid: string): DiscoveredService | null {
  const wanted = normalizeUuid(serviceUuid);
  return profile.services.find((service) => normalizeUuid(service.id) === wanted) ?? null;
}

/** Find a discovered characteristic by UUID within a service. */
export function findCharacteristic(
  service: DiscoveredService,
  characteristicUuid: string,
): DiscoveredCharacteristic | null {
  const wanted = normalizeUuid(characteristicUuid);
  const details = service.characteristicDetails ?? [];
  return details.find((characteristic) => normalizeUuid(characteristic.id) === wanted) ?? null;
}

/** A request to execute one GATT operation. */
export type GattCommandRequest = {
  requestId: string;
  deviceId: string;
  sessionId: string;
  operation: GattOperation;
  serviceUuid: string;
  characteristicUuid: string;
  /** Base64 payload. Required for `write`, forbidden otherwise. */
  value: string | null;
  requestedAt: number;
  /** True when the user explicitly confirmed a destructive operation. */
  confirmed: boolean;
};

/**
 * The native execution result.
 *
 * `acknowledged` is the platform's own statement that it carried the operation
 * out. It is separate from `status` on purpose: a call can complete without the
 * platform acknowledging anything, and that must not be reported as success.
 */
export type GattCommandOutcome = {
  status: "ok" | "unsupported" | "permission-denied" | "connection-lost" | "failed";
  detail: string;
  /** Base64 value for a read. Null for every other operation. */
  value: string | null;
  /** True only when the platform confirmed the operation reached the device. */
  acknowledged: boolean;
  /** Human-readable evidence of the state change. Null when there is none. */
  evidence: string | null;
  elapsedMs: number;
};

/** Why a request was refused before it reached the native layer. */
export type GattPlanRefusal = {
  state: "unsupported" | "permission-denied" | "rejected";
  code: string;
  message: string;
  retryable: boolean;
};

export type GattPlan =
  | { ok: true; request: GattCommandRequest; capabilityId: string; evidence: string }
  | { ok: false; refusal: GattPlanRefusal };

/**
 * Decide whether a GATT operation may be dispatched, using only discovered
 * evidence.
 *
 * Every refusal is a distinct, machine-readable code so the Device Center can
 * explain exactly which piece of evidence was missing rather than showing a
 * generic failure.
 */
export function planGattCommand(input: {
  profile: DeviceProfile | null;
  deviceId: string;
  sessionId: string;
  operation: GattOperation;
  serviceUuid: string;
  characteristicUuid: string;
  value?: string | null;
  confirmed?: boolean;
  requestId: string;
  now: number;
}): GattPlan {
  const { operation } = input;

  if (!GATT_OPERATIONS.includes(operation)) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "UNKNOWN_OPERATION",
        message: `"${String(operation)}" is not a GATT operation this build can execute.`,
        retryable: false,
      },
    };
  }

  if (!input.profile) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "DEVICE_NOT_REGISTERED",
        message: `Device "${input.deviceId}" is not registered, so no discovered evidence exists for it.`,
        retryable: false,
      },
    };
  }

  const profile = input.profile;

  // A profile that was never enumerated has no services, and therefore no
  // evidence. Refusing here is what stops an advertisement-only device from
  // being treated as if its GATT table were known.
  if (profile.verification !== "verified") {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "DEVICE_NOT_ENUMERATED",
        message: `Device "${input.deviceId}" has not had its services enumerated, so no characteristic can be addressed.`,
        retryable: true,
      },
    };
  }

  const service = findService(profile, input.serviceUuid);
  if (!service) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "SERVICE_NOT_DISCOVERED",
        message: `Service "${input.serviceUuid}" was not discovered on device "${input.deviceId}".`,
        retryable: false,
      },
    };
  }

  const characteristic = findCharacteristic(service, input.characteristicUuid);
  if (!characteristic) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "CHARACTERISTIC_NOT_DISCOVERED",
        message: `Characteristic "${input.characteristicUuid}" was not discovered in service "${service.id}".`,
        retryable: false,
      },
    };
  }

  // The core gate: the discovered properties must permit the operation.
  if (!characteristicSupports(characteristic, operation)) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC",
        message:
          `Characteristic "${characteristic.id}" reported [${characteristic.properties.join(", ") || "no properties"}], ` +
          `which does not permit "${operation}".`,
        retryable: false,
      },
    };
  }

  // The capability must also be present on the profile. This is normally implied
  // by the property check above, but it is asserted independently so a profile
  // whose capabilities were pruned cannot still be executed against.
  const capabilityId = capabilityForOperation(operation);
  if (!profile.capabilities.some((capability) => capability.id === capabilityId)) {
    return {
      ok: false,
      refusal: {
        state: "unsupported",
        code: "CAPABILITY_MISSING",
        message: `Device "${input.deviceId}" does not carry capability "${capabilityId}".`,
        retryable: false,
      },
    };
  }

  // Argument shape: a write needs a payload, everything else must not carry one.
  if (operation === "write") {
    if (typeof input.value !== "string" || input.value.length === 0) {
      return {
        ok: false,
        refusal: {
          state: "rejected",
          code: "WRITE_VALUE_REQUIRED",
          message: "A write requires a base64 value.",
          retryable: true,
        },
      };
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.value)) {
      return {
        ok: false,
        refusal: {
          state: "rejected",
          code: "WRITE_VALUE_NOT_BASE64",
          message: "The write value is not valid base64.",
          retryable: true,
        },
      };
    }
    if (input.value.length > 1024) {
      return {
        ok: false,
        refusal: {
          state: "rejected",
          code: "WRITE_VALUE_TOO_LARGE",
          message: "The write value exceeds the 1024-character limit.",
          retryable: true,
        },
      };
    }
  } else if (input.value !== undefined && input.value !== null && input.value !== "") {
    return {
      ok: false,
      refusal: {
        state: "rejected",
        code: "VALUE_NOT_ALLOWED",
        message: `Operation "${operation}" does not accept a value.`,
        retryable: true,
      },
    };
  }

  return {
    ok: true,
    capabilityId,
    evidence: `gatt:${normalizeUuid(service.id)}/${normalizeUuid(characteristic.id)}#${operation}`,
    request: {
      requestId: input.requestId,
      deviceId: input.deviceId,
      sessionId: input.sessionId,
      operation,
      serviceUuid: normalizeUuid(service.id),
      characteristicUuid: normalizeUuid(characteristic.id),
      value: operation === "write" ? (input.value ?? null) : null,
      requestedAt: input.now,
      confirmed: Boolean(input.confirmed),
    },
  };
}

/**
 * Validate a native execution result before it is trusted.
 *
 * The native layer is a separate compilation unit, so its payload is treated as
 * untrusted. A malformed result is a failure, never a success.
 */
export function isWellFormedOutcome(value: unknown): value is GattCommandOutcome {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<GattCommandOutcome>;
  if (typeof candidate.status !== "string") return false;
  if (!["ok", "unsupported", "permission-denied", "connection-lost", "failed"].includes(candidate.status)) return false;
  if (typeof candidate.detail !== "string") return false;
  if (candidate.value !== null && typeof candidate.value !== "string") return false;
  if (typeof candidate.acknowledged !== "boolean") return false;
  if (candidate.evidence !== null && typeof candidate.evidence !== "string") return false;
  if (typeof candidate.elapsedMs !== "number" || !Number.isFinite(candidate.elapsedMs)) return false;
  return true;
}

/**
 * Decide the terminal lifecycle state for a native outcome.
 *
 * This is the single place that maps a native result onto the command state
 * machine, so the mapping is testable without a radio and cannot drift between
 * the read, write and subscribe paths.
 *
 * The important case is the last one: a native call that reports `ok` but did
 * not acknowledge the operation is a **failure**, not a success. That is the
 * difference between "the button was pressed" and "the device did something".
 */
export function terminalStateForOutcome(
  outcome: GattCommandOutcome,
  operation: GattOperation,
): { state: "verified" | "unsupported" | "permission-denied" | "connection-lost" | "failed"; code: string; message: string } {
  switch (outcome.status) {
    case "unsupported":
      return { state: "unsupported", code: "NATIVE_UNSUPPORTED", message: outcome.detail };
    case "permission-denied":
      return { state: "permission-denied", code: "NATIVE_PERMISSION_DENIED", message: outcome.detail };
    case "connection-lost":
      return { state: "connection-lost", code: "NATIVE_CONNECTION_LOST", message: outcome.detail };
    case "failed":
      return { state: "failed", code: "NATIVE_EXECUTION_FAILED", message: outcome.detail };
    case "ok":
    default:
      break;
  }

  if (!outcome.acknowledged) {
    return {
      state: "failed",
      code: "NOT_ACKNOWLEDGED",
      message: `The platform completed the call without acknowledging the ${operation}. No device state change can be claimed.`,
    };
  }

  // A read that acknowledged but returned nothing is not a verified read: there
  // is no value to show and no evidence the characteristic was actually read.
  if (operation === "read" && (outcome.value === null || outcome.value === "")) {
    return {
      state: "failed",
      code: "READ_RETURNED_NO_VALUE",
      message: "The platform acknowledged the read but returned no value.",
    };
  }

  if (!outcome.evidence) {
    return {
      state: "failed",
      code: "EVIDENCE_REQUIRED",
      message: `The platform acknowledged the ${operation} but supplied no evidence of the state change.`,
    };
  }

  return { state: "verified", code: "VERIFIED", message: outcome.detail };
}
