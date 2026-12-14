/**
 * M0.7.1 — Bluetooth GATT discovery contract.
 *
 * This file is the seam between the native GATT implementations (Kotlin on
 * Android, CoreBluetooth on iOS) and the platform-neutral capability model.
 *
 * Two rules govern everything here:
 *
 *  1. **Nothing is invented.** A capability is derived only from a
 *     characteristic the platform actually reported, and its evidence is the
 *     UUID that produced it. A device with no readable characteristic gets no
 *     `bluetooth.gatt.read` capability — not a default, not a guess.
 *
 *  2. **Absence is explicit.** A platform that cannot scan, a permission that
 *     was not granted, and a scan that found nothing are three different
 *     outcomes and are reported as three different results. None of them is
 *     allowed to look like success.
 */
import type {
  AdapterId,
  ConnectionType,
  DeviceCategory,
  DeviceProfile,
  PlatformId,
  ProtocolId,
} from "./types";
import { createCapability, createEmptyProfile } from "./registry";

/** GATT characteristic properties, as reported by the platform. */
export type GattProperty =
  | "read"
  | "write"
  | "write-no-response"
  | "notify"
  | "indicate"
  | "broadcast"
  | "authenticated-signed-writes"
  | "extended-properties";

/** One characteristic observed during service discovery. */
export type GattCharacteristic = {
  /** Canonical lowercase UUID, e.g. `00002a37-0000-1000-8000-00805f9b34fb`. */
  uuid: string;
  /** Properties the platform reported. Empty means "observed, no usable property". */
  properties: GattProperty[];
  /** True when the platform exposed a human-readable description. */
  description?: string | null;
};

/** One service observed during service discovery. */
export type GattService = {
  uuid: string;
  /** True for a primary service, false for a secondary/included one. */
  primary: boolean;
  characteristics: GattCharacteristic[];
};

/**
 * A device as the native layer actually observed it.
 *
 * `address` is the platform's transport handle. On Android it is the BLE MAC;
 * on iOS it is the `CBPeripheral` identifier UUID. It is never logged and never
 * used as the public device id — `toDeviceProfile` hashes it.
 */
export type GattObservation = {
  /** Platform transport handle. Never a credential, never logged. */
  address: string;
  /** Advertised name, when the platform reported one. */
  name: string | null;
  /** Signal strength in dBm, when reported. */
  rssi: number | null;
  /** True when the platform reported the device as connectable. */
  connectable: boolean;
  /** Services discovered after connecting. Empty when discovery did not run. */
  services: GattService[];
  /** Epoch ms the observation was made. */
  observedAt: number;
};

/**
 * The native discovery result.
 *
 * `status` is the honest outcome of the scan, and it is what the JS layer keys
 * off. `devices` is only meaningful when `status === "ok"`.
 */
export type GattDiscoveryResult = {
  status: "ok" | "permission-denied" | "bluetooth-off" | "unsupported" | "failed";
  /** Machine-readable detail for the Device Center. Never contains a secret. */
  detail: string;
  /** Only devices actually observed. Empty on any non-ok status. */
  devices: GattObservation[];
  /** How long the scan actually ran, in ms. */
  elapsedMs: number;
};

/** Options for a GATT discovery run. */
export type GattDiscoveryOptions = {
  /** Hard bound on the scan. The native layer must honour it. */
  timeoutMs: number;
  /**
   * When true, connect to each observed device and enumerate its services.
   * When false, only advertisement data is returned and no capability can be
   * derived — which is the honest result for a scan-only pass.
   */
  enumerateServices: boolean;
};

/**
 * Map a GATT property to the capability it justifies.
 *
 * Only properties that imply a real, exercisable operation produce a
 * capability. `broadcast` and `extended-properties` are descriptive flags, not
 * operations, so they map to nothing.
 */
export function capabilityForProperty(property: GattProperty): { id: string; label: string } | null {
  switch (property) {
    case "read":
      return { id: "bluetooth.gatt.read", label: "Read GATT characteristic" };
    case "write":
    case "write-no-response":
    case "authenticated-signed-writes":
      return { id: "bluetooth.gatt.write", label: "Write GATT characteristic" };
    case "notify":
    case "indicate":
      return { id: "bluetooth.gatt.subscribe", label: "Subscribe to GATT notifications" };
    case "broadcast":
    case "extended-properties":
      return null;
    default:
      return null;
  }
}

/**
 * Derive a stable, non-reversible device id from a transport address.
 *
 * The raw address is a MAC on Android, which is a persistent hardware
 * identifier. It must not become the public device id, so it is hashed with a
 * deterministic 64-bit FNV-1a. This is an identifier, not a security boundary:
 * it prevents accidental exposure in the UI and in logs, and it keeps the id
 * stable across scans so duplicate detection works.
 */
export function deviceIdFromAddress(address: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const normalized = address.trim().toLowerCase();
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= BigInt(normalized.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return `bt-${hash.toString(16).padStart(16, "0")}`;
}

/** Normalize a UUID to the canonical lowercase 128-bit form when possible. */
export function normalizeUuid(uuid: string): string {
  const trimmed = uuid.trim().toLowerCase();
  // A 16-bit short UUID expands to the Bluetooth base UUID.
  if (/^[0-9a-f]{4}$/.test(trimmed)) {
    return `0000${trimmed}-0000-1000-8000-00805f9b34fb`;
  }
  if (/^[0-9a-f]{8}$/.test(trimmed)) {
    return `${trimmed}-0000-1000-8000-00805f9b34fb`;
  }
  return trimmed;
}

/**
 * Infer a coarse device category from the services actually observed.
 *
 * This is a classification of evidence, not a guess about the product: a device
 * exposing the Heart Rate service is a wearable because the Bluetooth SIG says
 * that service means heart rate. A device exposing nothing recognisable stays
 * `unknown`.
 */
export function categoryFromServices(services: GattService[]): DeviceCategory {
  const uuids = new Set(services.map((service) => normalizeUuid(service.uuid)));
  // Bluetooth SIG assigned service UUIDs.
  if (uuids.has("0000180d-0000-1000-8000-00805f9b34fb")) return "wearable"; // Heart Rate
  if (uuids.has("0000180f-0000-1000-8000-00805f9b34fb")) return "wearable"; // Battery (weak, but common on wearables)
  if (uuids.has("0000110b-0000-1000-8000-00805f9b34fb")) return "audio"; // A2DP Sink
  if (uuids.has("0000110a-0000-1000-8000-00805f9b34fb")) return "audio"; // A2DP Source
  if (uuids.has("0000110e-0000-1000-8000-00805f9b34fb")) return "audio"; // AVRCP
  if (uuids.has("00001812-0000-1000-8000-00805f9b34fb")) return "peripheral"; // HID
  return "unknown";
}

/**
 * Convert one native observation into a device profile.
 *
 * Every capability carries `protocol-discovered` provenance and the UUID of the
 * characteristic that justified it. A device with no services yields a profile
 * with no capabilities and `verification: "unverified"` — which is the truth.
 */
export function toDeviceProfile(
  observation: GattObservation,
  options: { platform: PlatformId; adapter?: AdapterId; connectionType?: ConnectionType },
): DeviceProfile {
  const adapter: AdapterId = options.adapter ?? "bluetooth";
  const connectionType: ConnectionType = options.connectionType ?? "bluetooth-le";
  const observedAt = observation.observedAt;

  const base = createEmptyProfile({
    deviceId: deviceIdFromAddress(observation.address),
    adapter,
    platform: options.platform,
    connectionType,
    name: observation.name,
    manufacturer: null,
    transportRef: deviceIdFromAddress(observation.address),
  });

  const services = observation.services.map((service) => ({
    id: normalizeUuid(service.uuid),
    name: null,
    protocol: "bluetooth.gatt" as ProtocolId,
    characteristics: service.characteristics.map((characteristic) => normalizeUuid(characteristic.uuid)),
    // M0.7.2 — keep the reported properties. Without them the profile would
    // record *that* a characteristic exists but not *what it can do*, and no
    // operation could be planned against it.
    characteristicDetails: service.characteristics.map((characteristic) => ({
      id: normalizeUuid(characteristic.uuid),
      properties: [...characteristic.properties],
      description: characteristic.description ?? null,
    })),
    discoveredAt: observedAt,
  }));

  // Derive capabilities from characteristics, deduplicated by capability id.
  // The first characteristic that justifies a capability becomes its evidence.
  const capabilities = new Map<string, ReturnType<typeof createCapability>>();
  for (const service of observation.services) {
    for (const characteristic of service.characteristics) {
      for (const property of characteristic.properties) {
        const mapped = capabilityForProperty(property);
        if (!mapped) continue;
        if (capabilities.has(mapped.id)) continue;
        capabilities.set(
          mapped.id,
          createCapability({
            id: mapped.id,
            label: mapped.label,
            adapter,
            protocol: "bluetooth.gatt",
            provenance: "protocol-discovered",
            reference: `gatt:${normalizeUuid(service.uuid)}/${normalizeUuid(characteristic.uuid)}#${property}`,
            observedAt,
            destructive: false,
          }),
        );
      }
    }
  }

  const protocols: ProtocolId[] = services.length > 0 ? ["bluetooth.gatt"] : [];

  return {
    ...base,
    category: categoryFromServices(observation.services),
    protocols,
    services,
    capabilities: [...capabilities.values()],
    // A profile is only "verified" when services were actually enumerated. An
    // advertisement-only observation is real, but it is not verified.
    verification: services.length > 0 ? "verified" : "unverified",
    lastDiscoveredAt: observedAt,
    connectionState: "discovered",
  };
}

/**
 * Convert a whole native result into profiles.
 *
 * Returns an empty array for every non-ok status. That is deliberate: a failed
 * scan must never be presented as "found nothing", and it must never be
 * presented as "found something" either.
 */
export function toDeviceProfiles(
  result: GattDiscoveryResult,
  options: { platform: PlatformId; adapter?: AdapterId; connectionType?: ConnectionType },
): DeviceProfile[] {
  if (result.status !== "ok") return [];
  return result.devices.map((observation) => toDeviceProfile(observation, options));
}

/**
 * Validate a native result before it is trusted.
 *
 * The native layer is a separate compilation unit and its payload crosses a
 * bridge, so it is treated as untrusted input: a malformed observation is
 * dropped rather than allowed to produce a half-built profile.
 */
export function isWellFormedObservation(value: unknown): value is GattObservation {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<GattObservation>;
  if (typeof candidate.address !== "string" || candidate.address.length === 0) return false;
  if (candidate.address.length > 128) return false;
  if (candidate.name !== null && typeof candidate.name !== "string") return false;
  if (candidate.rssi !== null && typeof candidate.rssi !== "number") return false;
  if (typeof candidate.connectable !== "boolean") return false;
  if (typeof candidate.observedAt !== "number" || !Number.isFinite(candidate.observedAt)) return false;
  if (!Array.isArray(candidate.services)) return false;
  for (const service of candidate.services) {
    if (typeof service?.uuid !== "string" || service.uuid.length === 0) return false;
    if (typeof service.primary !== "boolean") return false;
    if (!Array.isArray(service.characteristics)) return false;
    for (const characteristic of service.characteristics) {
      if (typeof characteristic?.uuid !== "string" || characteristic.uuid.length === 0) return false;
      if (!Array.isArray(characteristic.properties)) return false;
    }
  }
  return true;
}

/** Filter a native payload down to the observations that pass validation. */
export function sanitizeObservations(devices: unknown): { accepted: GattObservation[]; rejected: number } {
  if (!Array.isArray(devices)) return { accepted: [], rejected: 0 };
  const accepted: GattObservation[] = [];
  let rejected = 0;
  for (const device of devices) {
    if (isWellFormedObservation(device)) accepted.push(device);
    else rejected += 1;
  }
  return { accepted, rejected };
}
