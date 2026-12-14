/**
 * M0.7.2 — Device Center GATT view model.
 *
 * A pure mapping from a `DeviceProfile` to what the screen renders. Keeping it
 * out of the component is what makes the screen's state handling testable
 * without a renderer, and it is where the display rules are enforced:
 *
 *  - A device that was never enumerated is shown as `not-enumerated`, never as
 *    verified, and its services list is empty rather than a placeholder.
 *  - A characteristic shows only the properties the platform reported. An
 *    operation the properties do not permit is marked unavailable, with the
 *    reason, rather than hidden or shown as a working button.
 *  - Nothing is invented: no service, no characteristic, no capability.
 */
import type { DeviceProfile, DiscoveredService } from "./types";
import { GATT_OPERATIONS, characteristicSupports, type GattOperation } from "./gatt-command";

/** How the screen should present one characteristic. */
export type CharacteristicView = {
  uuid: string;
  /** Properties the platform reported, verbatim. */
  properties: string[];
  /** True when the platform reported no usable property at all. */
  hasNoProperties: boolean;
  /** Per-operation availability, derived only from the reported properties. */
  operations: OperationView[];
};

export type OperationView = {
  operation: GattOperation;
  available: boolean;
  /** Why it is unavailable. Null when available. */
  reason: string | null;
};

/** How the screen should present one service. */
export type ServiceView = {
  uuid: string;
  primary: boolean;
  characteristics: CharacteristicView[];
  /** True when the service was discovered but its characteristics were not. */
  characteristicsUnknown: boolean;
};

/**
 * The overall state of a device's GATT table.
 *
 * `not-enumerated` and `unavailable` are distinct on purpose: the first means
 * the device was seen but its services were never read, the second means the
 * adapter cannot run here at all. Neither may be rendered as verified.
 */
export type GattViewState = "not-enumerated" | "enumerated" | "unavailable";

export type GattDeviceView = {
  deviceId: string;
  name: string | null;
  state: GattViewState;
  /** True only when services were actually enumerated. */
  verified: boolean;
  /** Human-readable explanation of the state. Never a success claim. */
  stateDetail: string;
  services: ServiceView[];
  /** Total characteristics across all services. */
  characteristicCount: number;
  /** Operations available anywhere on the device, deduplicated. */
  availableOperations: GattOperation[];
};

/** Build the per-operation availability for one characteristic. */
export function operationsForCharacteristic(properties: string[]): OperationView[] {
  const characteristic = { id: "", properties };
  return GATT_OPERATIONS.map((operation) => {
    const available = characteristicSupports(characteristic, operation);
    return {
      operation,
      available,
      reason: available
        ? null
        : properties.length === 0
          ? "The platform reported no properties for this characteristic."
          : `The characteristic reported [${properties.join(", ")}], which does not permit "${operation}".`,
    };
  });
}

/** Build the view for one discovered service. */
export function serviceView(service: DiscoveredService): ServiceView {
  const details = service.characteristicDetails;
  // A service with no `characteristicDetails` was discovered by a build that
  // did not record properties. Its characteristics are known by id only, and no
  // operation can be planned against them.
  const characteristics: CharacteristicView[] = (details ?? []).map((characteristic) => ({
    uuid: characteristic.id,
    properties: [...characteristic.properties],
    hasNoProperties: characteristic.properties.length === 0,
    operations: operationsForCharacteristic(characteristic.properties),
  }));

  return {
    uuid: service.id,
    primary: true,
    characteristics,
    characteristicsUnknown: details === undefined,
  };
}

/**
 * Build the whole device view.
 *
 * `adapterAvailable` is passed in rather than probed here so the mapping stays
 * pure; the screen supplies the real adapter status it already fetched.
 */
export function gattDeviceView(profile: DeviceProfile | null, adapterAvailable: boolean): GattDeviceView | null {
  if (!profile) return null;

  if (!adapterAvailable) {
    return {
      deviceId: profile.deviceId,
      name: profile.name,
      state: "unavailable",
      verified: false,
      stateDetail: "The Bluetooth adapter cannot run in this build, so this device's GATT table cannot be read.",
      services: [],
      characteristicCount: 0,
      availableOperations: [],
    };
  }

  // The profile's own verification is the authority. A profile that was never
  // enumerated has no services, and must not be presented as verified.
  if (profile.verification !== "verified" || profile.services.length === 0) {
    return {
      deviceId: profile.deviceId,
      name: profile.name,
      state: "not-enumerated",
      verified: false,
      stateDetail:
        "This device was observed but its services were never enumerated, so no characteristic can be listed or executed against.",
      services: [],
      characteristicCount: 0,
      availableOperations: [],
    };
  }

  const services = profile.services.map(serviceView);
  const characteristicCount = services.reduce((total, service) => total + service.characteristics.length, 0);

  const available = new Set<GattOperation>();
  for (const service of services) {
    for (const characteristic of service.characteristics) {
      for (const operation of characteristic.operations) {
        if (operation.available) available.add(operation.operation);
      }
    }
  }

  return {
    deviceId: profile.deviceId,
    name: profile.name,
    state: "enumerated",
    verified: true,
    stateDetail: `Services were enumerated by the platform. ${characteristicCount} characteristic(s) across ${services.length} service(s).`,
    services,
    characteristicCount,
    availableOperations: GATT_OPERATIONS.filter((operation) => available.has(operation)),
  };
}
