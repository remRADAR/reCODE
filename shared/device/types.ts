/**
 * M0.7 — Platform-neutral device capability model.
 *
 * These types are the single source of truth shared by the JavaScript layer, the
 * native adapter boundaries and the test suite. They contain no platform APIs and
 * no protocol implementations: M0.7 establishes contracts, not drivers.
 *
 * Design rule enforced throughout this module: a capability may only exist if it
 * carries evidence of where it came from. There is no "assume it supports X" path.
 */

/** Runtime the adapter is executing on. */
export type PlatformId = "android" | "ios" | "web" | "unknown";

/** Physical transport a device is reached over. */
export type ConnectionType =
  | "bluetooth-classic"
  | "bluetooth-le"
  | "usb"
  | "wifi"
  | "infrared"
  | "loopback"
  | "none";

/** Coarse device class. Deliberately small; refined by protocol discovery later. */
export type DeviceCategory =
  | "phone"
  | "tablet"
  | "wearable"
  | "audio"
  | "tv"
  | "embedded"
  | "peripheral"
  | "unknown";

/** Wire protocol identifier. M0.7 registers these; it does not speak them. */
export type ProtocolId =
  | "bluetooth.spp"
  | "bluetooth.gatt"
  | "usb.bulk"
  | "adb"
  | "fastboot"
  | "irda"
  | "consumer-ir"
  | "browser.runtime";

/** Native adapter boundary. One per subsystem, independently testable. */
export type AdapterId = "bluetooth" | "usb-adb" | "infrared" | "browser";

export const ADAPTER_IDS: readonly AdapterId[] = ["bluetooth", "usb-adb", "infrared", "browser"];

/**
 * Where a capability came from. This is the anti-invention guard: the registry
 * refuses any capability whose provenance is not one of these three.
 */
export type CapabilityProvenance =
  | "protocol-discovered"
  | "verified-profile"
  | "user-confirmed";

export const CAPABILITY_PROVENANCES: readonly CapabilityProvenance[] = [
  "protocol-discovered",
  "verified-profile",
  "user-confirmed",
];

/** Outcome of the last verification attempt against a device or command. */
export type VerificationState = "unverified" | "verified" | "failed" | "stale";

/** Connection lifecycle. `unavailable` means the adapter itself cannot run here. */
export type ConnectionState =
  | "unavailable"
  | "available"
  | "discovering"
  | "discovered"
  | "connecting"
  | "connected"
  | "disconnecting"
  | "disconnected"
  | "error";

/** Evidence backing a capability. Required — a capability without evidence is rejected. */
export type CapabilityEvidence = {
  /** Which mechanism produced the claim. */
  source: "protocol" | "profile" | "user";
  /** Human-readable pointer: a GATT UUID, a profile file, a confirmation prompt id. */
  reference: string;
  /** When the evidence was observed (epoch ms). */
  observedAt: number;
};

/** A capability the device is known to support. */
export type DeviceCapability = {
  /** Stable dotted id, e.g. `bluetooth.gatt.read`. */
  id: string;
  label: string;
  adapter: AdapterId;
  protocol: ProtocolId;
  provenance: CapabilityProvenance;
  evidence: CapabilityEvidence;
  /** True when exercising it can change device state irreversibly. */
  destructive: boolean;
  /** True when the UI must obtain explicit confirmation before dispatch. */
  requiresConfirmation: boolean;
};

/**
 * A characteristic observed inside a discovered service.
 *
 * `properties` is what the platform actually reported. It is the evidence that
 * decides whether an operation may be executed against this characteristic, so
 * it is stored rather than discarded after capability derivation.
 */
export type DiscoveredCharacteristic = {
  /** Protocol-native characteristic identifier (GATT UUID). */
  id: string;
  /** Properties the platform reported. Empty means "observed, no usable property". */
  properties: string[];
  /** Human-readable description, when the platform exposed one. */
  description?: string | null;
};

/** A service exposed by the device during discovery. */
export type DiscoveredService = {
  /** Protocol-native service identifier (GATT UUID, USB interface, IR profile id). */
  id: string;
  name: string | null;
  protocol: ProtocolId;
  /** Characteristic / endpoint identifiers, when the protocol exposes them. */
  characteristics: string[];
  /**
   * M0.7.2 — the same characteristics with the properties the platform reported.
   *
   * Optional so a profile serialized before M0.7.2 still validates; when absent,
   * no operation can be planned against the service, which is the safe default.
   */
  characteristicDetails?: DiscoveredCharacteristic[];
  discoveredAt: number;
};

/** Platform permission identifiers this app can request. */
export type PermissionId =
  | "android.permission.BLUETOOTH_SCAN"
  | "android.permission.BLUETOOTH_CONNECT"
  | "android.permission.BLUETOOTH_ADVERTISE"
  | "android.permission.ACCESS_FINE_LOCATION"
  | "android.permission.USB_PERMISSION"
  | "ios.bluetooth.always"
  | "ios.local-network"
  | "adb.authorization"
  | "none";

/** A permission a device or command needs, with the reason it is needed. */
export type PermissionRequirement = {
  id: PermissionId;
  rationale: string;
  required: boolean;
  platform: PlatformId;
};

/** Runtime permission status as reported by the platform. */
export type PermissionStatus = "granted" | "denied" | "undetermined" | "unsupported";

export type PermissionReport = {
  id: PermissionId;
  status: PermissionStatus;
  /** Platform-specific detail, never a secret. */
  detail?: string;
};

/**
 * A device profile. Every field the milestone requires is present; optional
 * fields are explicitly nullable rather than absent so serialization is stable.
 */
export type DeviceProfile = {
  /** Stable internal identifier. Never a raw MAC address. */
  deviceId: string;
  name: string | null;
  manufacturer: string | null;
  category: DeviceCategory;
  connectionType: ConnectionType;
  platform: PlatformId;
  protocols: ProtocolId[];
  services: DiscoveredService[];
  capabilities: DeviceCapability[];
  permissions: PermissionRequirement[];
  connectionState: ConnectionState;
  lastDiscoveredAt: number | null;
  verification: VerificationState;
  /** Which adapter produced this profile. */
  adapter: AdapterId;
  /** Opaque transport handle (e.g. a hashed address). Never a credential. */
  transportRef: string | null;
};

/** Adapter availability, as probed from the real platform. */
export type AdapterStatus = {
  adapter: AdapterId;
  platform: PlatformId;
  /** True only when the platform reports the subsystem exists and is usable. */
  available: boolean;
  /** True when the adapter can actually run a protocol in this build. */
  implemented: boolean;
  /** Machine-readable reason when unavailable or unimplemented. */
  reason: AdapterUnavailableReason | null;
  /** Human-readable explanation shown in the Device Center. */
  detail: string;
  permissions: PermissionReport[];
};

export type AdapterUnavailableReason =
  | "ADAPTER_UNAVAILABLE"
  | "PLATFORM_UNSUPPORTED"
  | "PERMISSION_DENIED"
  | "HARDWARE_ABSENT"
  | "M0_7_NOT_IMPLEMENTED";

/** Discriminated result used by every adapter call. No throwing across the boundary. */
export type AdapterResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: AdapterUnavailableReason; code: string; message: string };

export function adapterOk<T>(value: T): AdapterResult<T> {
  return { ok: true, value };
}

export function adapterFail<T>(
  reason: AdapterUnavailableReason,
  code: string,
  message: string,
): AdapterResult<T> {
  return { ok: false, reason, code, message };
}
