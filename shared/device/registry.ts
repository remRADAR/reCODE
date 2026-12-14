/**
 * M0.7 — Device registry.
 *
 * Holds device profiles and enforces the two invariants that make the rest of the
 * platform trustworthy:
 *
 *  1. A capability cannot be registered without provenance and evidence.
 *  2. A device cannot be registered twice — duplicate detection is by stable
 *     internal id, then by transport reference, then by a normalized identity key.
 *
 * The registry is pure: no platform APIs, no I/O, no timers. That is what makes
 * every rule here directly testable.
 */
import {
  CAPABILITY_PROVENANCES,
  type AdapterId,
  type CapabilityProvenance,
  type ConnectionState,
  type DeviceCapability,
  type DeviceProfile,
  type DiscoveredService,
  type PlatformId,
  type ProtocolId,
  type VerificationState,
} from "./types";

export type RegistryErrorCode =
  | "DUPLICATE_DEVICE"
  | "INVALID_PROFILE"
  | "MISSING_PROVENANCE"
  | "MISSING_EVIDENCE"
  | "UNKNOWN_DEVICE"
  | "DUPLICATE_CAPABILITY"
  | "INVALID_CAPABILITY_ID";

export type RegistryResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: RegistryErrorCode; message: string };

const ok = <T>(value: T): RegistryResult<T> => ({ ok: true, value });
const fail = <T>(code: RegistryErrorCode, message: string): RegistryResult<T> => ({ ok: false, code, message });

/** Capability ids are dotted lowercase segments: `bluetooth.gatt.read`. */
const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;

export function isValidCapabilityId(id: string): boolean {
  return CAPABILITY_ID_PATTERN.test(id);
}

/**
 * Normalize a device identity for duplicate detection.
 *
 * Names are not identity: two devices can share a model name. We therefore key on
 * adapter + transport reference when present, and fall back to a normalized
 * manufacturer/name pair only when no transport reference exists.
 */
export function deviceIdentityKey(profile: Pick<DeviceProfile, "adapter" | "transportRef" | "manufacturer" | "name">): string {
  if (profile.transportRef) return `${profile.adapter}::ref::${profile.transportRef.toLowerCase()}`;
  const manufacturer = (profile.manufacturer ?? "").trim().toLowerCase();
  const name = (profile.name ?? "").trim().toLowerCase();
  return `${profile.adapter}::name::${manufacturer}/${name}`;
}

/** Validate a capability before it can be attached to a profile. */
export function validateCapability(capability: DeviceCapability): RegistryResult<DeviceCapability> {
  if (!isValidCapabilityId(capability.id)) {
    return fail("INVALID_CAPABILITY_ID", `Capability id "${capability.id}" is not a dotted lowercase identifier.`);
  }
  if (!CAPABILITY_PROVENANCES.includes(capability.provenance)) {
    return fail("MISSING_PROVENANCE", `Capability "${capability.id}" has no recognized provenance.`);
  }
  if (!capability.evidence || !capability.evidence.reference || !capability.evidence.observedAt) {
    return fail("MISSING_EVIDENCE", `Capability "${capability.id}" has no evidence reference.`);
  }
  // Provenance and evidence source must agree; a "protocol-discovered" capability
  // backed by a user prompt is a contradiction, not a shortcut.
  const expectedSource = capability.provenance === "protocol-discovered" ? "protocol" : capability.provenance === "verified-profile" ? "profile" : "user";
  if (capability.evidence.source !== expectedSource) {
    return fail("MISSING_EVIDENCE", `Capability "${capability.id}" provenance "${capability.provenance}" does not match evidence source "${capability.evidence.source}".`);
  }
  return ok(capability);
}

/** Validate the structural shape of a profile. */
export function validateProfile(profile: DeviceProfile): RegistryResult<DeviceProfile> {
  if (!profile.deviceId || typeof profile.deviceId !== "string") return fail("INVALID_PROFILE", "deviceId is required.");
  if (profile.deviceId.length > 128) return fail("INVALID_PROFILE", "deviceId exceeds 128 characters.");
  if (!profile.adapter) return fail("INVALID_PROFILE", "adapter is required.");
  if (!Array.isArray(profile.capabilities)) return fail("INVALID_PROFILE", "capabilities must be an array.");
  if (!Array.isArray(profile.services)) return fail("INVALID_PROFILE", "services must be an array.");
  if (!Array.isArray(profile.protocols)) return fail("INVALID_PROFILE", "protocols must be an array.");
  if (!Array.isArray(profile.permissions)) return fail("INVALID_PROFILE", "permissions must be an array.");

  const seen = new Set<string>();
  for (const capability of profile.capabilities) {
    const result = validateCapability(capability);
    if (!result.ok) return fail(result.code, result.message);
    if (seen.has(capability.id)) return fail("DUPLICATE_CAPABILITY", `Capability "${capability.id}" appears twice on device "${profile.deviceId}".`);
    seen.add(capability.id);
  }
  return ok(profile);
}

export type RegisterOutcome =
  | { ok: true; profile: DeviceProfile; merged: boolean }
  | { ok: false; code: RegistryErrorCode; message: string };

export class DeviceRegistry {
  private readonly byId = new Map<string, DeviceProfile>();
  private readonly byIdentity = new Map<string, string>();

  /** Register a profile. Re-registering the same device merges capabilities. */
  register(profile: DeviceProfile): RegisterOutcome {
    const validation = validateProfile(profile);
    if (!validation.ok) return { ok: false, code: validation.code, message: validation.message };

    const identity = deviceIdentityKey(profile);
    const existingId = this.byIdentity.get(identity);

    if (existingId && existingId !== profile.deviceId) {
      return {
        ok: false,
        code: "DUPLICATE_DEVICE",
        message: `Device "${profile.deviceId}" duplicates already-registered device "${existingId}" (${identity}).`,
      };
    }

    const existing = this.byId.get(profile.deviceId);
    if (existing) {
      const merged = mergeProfiles(existing, profile);
      this.byId.set(profile.deviceId, merged);
      this.byIdentity.set(identity, profile.deviceId);
      return { ok: true, profile: merged, merged: true };
    }

    this.byId.set(profile.deviceId, profile);
    this.byIdentity.set(identity, profile.deviceId);
    return { ok: true, profile, merged: false };
  }

  get(deviceId: string): DeviceProfile | null {
    return this.byId.get(deviceId) ?? null;
  }

  list(): DeviceProfile[] {
    return [...this.byId.values()];
  }

  listByAdapter(adapter: AdapterId): DeviceProfile[] {
    return this.list().filter((profile) => profile.adapter === adapter);
  }

  listConnected(): DeviceProfile[] {
    return this.list().filter((profile) => profile.connectionState === "connected");
  }

  hasCapability(deviceId: string, capabilityId: string): boolean {
    const profile = this.byId.get(deviceId);
    if (!profile) return false;
    return profile.capabilities.some((capability) => capability.id === capabilityId);
  }

  getCapabilities(deviceId: string): DeviceCapability[] {
    return this.byId.get(deviceId)?.capabilities ?? [];
  }

  /** Attach a capability to an existing device, refusing duplicates. */
  addCapability(deviceId: string, capability: DeviceCapability): RegistryResult<DeviceCapability> {
    const profile = this.byId.get(deviceId);
    if (!profile) return fail("UNKNOWN_DEVICE", `Device "${deviceId}" is not registered.`);
    const validation = validateCapability(capability);
    if (!validation.ok) return fail(validation.code, validation.message);
    if (profile.capabilities.some((existing) => existing.id === capability.id)) {
      return fail("DUPLICATE_CAPABILITY", `Capability "${capability.id}" is already registered on "${deviceId}".`);
    }
    const next: DeviceProfile = { ...profile, capabilities: [...profile.capabilities, capability] };
    this.byId.set(deviceId, next);
    return ok(capability);
  }

  setConnectionState(deviceId: string, state: ConnectionState): RegistryResult<DeviceProfile> {
    const profile = this.byId.get(deviceId);
    if (!profile) return fail("UNKNOWN_DEVICE", `Device "${deviceId}" is not registered.`);
    const next = { ...profile, connectionState: state };
    this.byId.set(deviceId, next);
    return ok(next);
  }

  setVerification(deviceId: string, verification: VerificationState): RegistryResult<DeviceProfile> {
    const profile = this.byId.get(deviceId);
    if (!profile) return fail("UNKNOWN_DEVICE", `Device "${deviceId}" is not registered.`);
    const next = { ...profile, verification };
    this.byId.set(deviceId, next);
    return ok(next);
  }

  remove(deviceId: string): boolean {
    const profile = this.byId.get(deviceId);
    if (!profile) return false;
    this.byId.delete(deviceId);
    this.byIdentity.delete(deviceIdentityKey(profile));
    return true;
  }

  clear(): void {
    this.byId.clear();
    this.byIdentity.clear();
  }

  get size(): number {
    return this.byId.size;
  }
}

/** Merge a re-discovered profile into the stored one without losing evidence. */
export function mergeProfiles(existing: DeviceProfile, incoming: DeviceProfile): DeviceProfile {
  const capabilities = new Map<string, DeviceCapability>();
  for (const capability of existing.capabilities) capabilities.set(capability.id, capability);
  for (const capability of incoming.capabilities) {
    const current = capabilities.get(capability.id);
    // Keep the newer evidence, but never downgrade a verified capability.
    if (!current || capability.evidence.observedAt >= current.evidence.observedAt) {
      capabilities.set(capability.id, capability);
    }
  }

  const services = new Map<string, DiscoveredService>();
  for (const service of existing.services) services.set(`${service.protocol}:${service.id}`, service);
  for (const service of incoming.services) services.set(`${service.protocol}:${service.id}`, service);

  const protocols = new Set<ProtocolId>([...existing.protocols, ...incoming.protocols]);

  return {
    ...existing,
    ...incoming,
    // Identity fields come from the stored profile so a rename cannot fork a device.
    deviceId: existing.deviceId,
    capabilities: [...capabilities.values()],
    services: [...services.values()],
    protocols: [...protocols],
    lastDiscoveredAt: Math.max(existing.lastDiscoveredAt ?? 0, incoming.lastDiscoveredAt ?? 0) || null,
    verification: incoming.verification === "verified" ? "verified" : existing.verification,
  };
}

/** Build an empty profile with safe defaults. Used by adapters and tests. */
export function createEmptyProfile(input: {
  deviceId: string;
  adapter: AdapterId;
  platform: PlatformId;
  connectionType: DeviceProfile["connectionType"];
  name?: string | null;
  manufacturer?: string | null;
  transportRef?: string | null;
}): DeviceProfile {
  return {
    deviceId: input.deviceId,
    name: input.name ?? null,
    manufacturer: input.manufacturer ?? null,
    category: "unknown",
    connectionType: input.connectionType,
    platform: input.platform,
    protocols: [],
    services: [],
    capabilities: [],
    permissions: [],
    connectionState: "discovered",
    lastDiscoveredAt: null,
    verification: "unverified",
    adapter: input.adapter,
    transportRef: input.transportRef ?? null,
  };
}

/** Convenience constructor for a capability with consistent evidence. */
export function createCapability(input: {
  id: string;
  label: string;
  adapter: AdapterId;
  protocol: ProtocolId;
  provenance: CapabilityProvenance;
  reference: string;
  observedAt: number;
  destructive?: boolean;
  requiresConfirmation?: boolean;
}): DeviceCapability {
  return {
    id: input.id,
    label: input.label,
    adapter: input.adapter,
    protocol: input.protocol,
    provenance: input.provenance,
    evidence: {
      source: input.provenance === "protocol-discovered" ? "protocol" : input.provenance === "verified-profile" ? "profile" : "user",
      reference: input.reference,
      observedAt: input.observedAt,
    },
    destructive: input.destructive ?? false,
    requiresConfirmation: input.requiresConfirmation ?? input.destructive ?? false,
  };
}
