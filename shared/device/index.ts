/**
 * M0.7 — Device capability platform, public surface.
 *
 * Import from `@/shared/device` rather than reaching into individual modules.
 */
export * from "./types";
export * from "./command";
export * from "./registry";
export * from "./engine";
export * from "./service";
export * from "./catalogue";
export * from "./gatt";
export * from "./gatt-command";
export * from "./gatt-view";
export * from "./adapters/types";
export { BluetoothAdapter } from "./adapters/bluetooth";
export type { GattDiscoveryOutcome } from "./adapters/bluetooth";
export { UsbAdbAdapter } from "./adapters/usb-adb";
export { InfraredAdapter } from "./adapters/infrared";
export { BrowserAdapter } from "./adapters/browser";
export { getNativeDeviceModule, setNativeDeviceModuleForTesting, currentPlatform } from "./adapters/native-bridge";
