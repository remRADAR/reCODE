/**
 * M0.7 — Command catalogue.
 *
 * These definitions register the *contracts* for the commands later milestones will
 * implement. Every entry is `implemented: false`, which the engine turns into an
 * explicit `unsupported` result. That is deliberate: the catalogue documents the
 * shape of the future work without pretending any of it works today.
 *
 * Destructive commands are classified here, not at the call site, so the
 * confirmation requirement cannot be forgotten by a UI.
 */
import type { CommandDefinition } from "./command";
import type { PermissionRequirement } from "./types";

const btConnect: PermissionRequirement = {
  id: "android.permission.BLUETOOTH_CONNECT",
  rationale: "Required to connect to and exchange data with a Bluetooth device.",
  required: true,
  platform: "android",
};
const usbPermission: PermissionRequirement = {
  id: "android.permission.USB_PERMISSION",
  rationale: "Required for the user to authorize access to a USB device.",
  required: true,
  platform: "android",
};
const adbAuthorization: PermissionRequirement = {
  id: "adb.authorization",
  rationale: "The target device must have authorized this host's debugging key. This cannot be bypassed.",
  required: true,
  platform: "android",
};

export const COMMAND_CATALOGUE: CommandDefinition[] = [
  {
    commandId: "bluetooth.gatt.read",
    label: "Read GATT characteristic",
    adapter: "bluetooth",
    protocol: "bluetooth.gatt",
    requiredCapabilities: ["bluetooth.gatt.read"],
    requiredPermissions: [btConnect],
    argumentSchema: [
      { name: "serviceId", type: "string", required: true, maxLength: 64, forbiddenPattern: "[^0-9a-fA-F-]" },
      { name: "characteristicId", type: "string", required: true, maxLength: 64, forbiddenPattern: "[^0-9a-fA-F-]" },
    ],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
  {
    commandId: "bluetooth.gatt.write",
    label: "Write GATT characteristic",
    adapter: "bluetooth",
    protocol: "bluetooth.gatt",
    requiredCapabilities: ["bluetooth.gatt.write"],
    requiredPermissions: [btConnect],
    argumentSchema: [
      { name: "serviceId", type: "string", required: true, maxLength: 64, forbiddenPattern: "[^0-9a-fA-F-]" },
      { name: "characteristicId", type: "string", required: true, maxLength: 64, forbiddenPattern: "[^0-9a-fA-F-]" },
      { name: "value", type: "bytes", required: true, maxLength: 512 },
    ],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
  {
    commandId: "bluetooth.spp.send",
    label: "Send serial data",
    adapter: "bluetooth",
    protocol: "bluetooth.spp",
    requiredCapabilities: ["bluetooth.spp.send"],
    requiredPermissions: [btConnect],
    argumentSchema: [{ name: "payload", type: "bytes", required: true, maxLength: 1024 }],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
  {
    commandId: "usb.device.describe",
    label: "Describe USB device",
    adapter: "usb-adb",
    protocol: "usb.bulk",
    requiredCapabilities: ["usb.device.describe"],
    requiredPermissions: [usbPermission],
    argumentSchema: [],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
  {
    commandId: "adb.shell",
    label: "Run ADB shell command",
    adapter: "usb-adb",
    protocol: "adb",
    requiredCapabilities: ["adb.shell"],
    requiredPermissions: [usbPermission, adbAuthorization],
    argumentSchema: [
      { name: "command", type: "string", required: true, maxLength: 512, forbiddenPattern: "[;&|`$><\\n\\r]" },
      { name: "timeoutMs", type: "number", required: false, min: 100, max: 30_000 },
    ],
    destructive: true,
    requiresConfirmation: true,
    implemented: false,
  },
  {
    commandId: "adb.reboot",
    label: "Reboot device",
    adapter: "usb-adb",
    protocol: "adb",
    requiredCapabilities: ["adb.reboot"],
    requiredPermissions: [usbPermission, adbAuthorization],
    argumentSchema: [{ name: "mode", type: "enum", required: true, values: ["system", "recovery", "bootloader"] }],
    destructive: true,
    requiresConfirmation: true,
    implemented: false,
  },
  {
    commandId: "fastboot.flash",
    label: "Flash partition",
    adapter: "usb-adb",
    protocol: "fastboot",
    requiredCapabilities: ["fastboot.flash"],
    requiredPermissions: [usbPermission],
    argumentSchema: [
      { name: "partition", type: "string", required: true, maxLength: 32, forbiddenPattern: "[^a-z0-9_]" },
      { name: "image", type: "bytes", required: true, maxLength: 1_048_576 },
    ],
    destructive: true,
    requiresConfirmation: true,
    implemented: false,
  },
  {
    commandId: "infrared.transmit",
    label: "Transmit IR pattern",
    adapter: "infrared",
    protocol: "consumer-ir",
    requiredCapabilities: ["infrared.transmit"],
    requiredPermissions: [],
    argumentSchema: [
      { name: "frequencyHz", type: "number", required: true, min: 30_000, max: 60_000 },
      { name: "pattern", type: "string", required: true, maxLength: 2048, forbiddenPattern: "[^0-9,]" },
    ],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
  {
    commandId: "browser.runtime.evaluate",
    label: "Evaluate in browser runtime",
    adapter: "browser",
    protocol: "browser.runtime",
    requiredCapabilities: ["browser.runtime.evaluate"],
    requiredPermissions: [],
    argumentSchema: [{ name: "source", type: "string", required: true, maxLength: 65_536 }],
    destructive: false,
    requiresConfirmation: false,
    implemented: false,
  },
];

/** Register the whole catalogue on an engine. */
export function registerCatalogue(register: (definition: CommandDefinition) => void): void {
  for (const definition of COMMAND_CATALOGUE) register(definition);
}

/** Commands that must never run without explicit confirmation. */
export function destructiveCommands(): CommandDefinition[] {
  return COMMAND_CATALOGUE.filter((definition) => definition.destructive);
}
