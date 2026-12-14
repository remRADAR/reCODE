# Recoder M0.7 — Device Capability Foundation

Recoder is a mobile-first coding environment whose first device-native proof runs user JavaScript on the phone, serves the active project over loopback, and renders that preview in a separate WebView. The application-private workspace continues to use AsyncStorage and survives application restarts.


## M0.7 — Device capability platform

M0.7 adds a modular, cross-platform device-capability platform on top of the M0.6
device-native runtime. It establishes contracts, native adapter boundaries, a
command lifecycle and a Device Center; it does **not** implement Bluetooth, ADB,
infrared or browser transports.

- `shared/device/types.ts` — platform-neutral device model (identity, category,
  connection type, protocols, services, capabilities, permissions, connection and
  verification state).
- `shared/device/registry.ts` — device registry with duplicate detection and a
  capability provenance gate. A capability cannot be registered without evidence.
- `shared/device/command.ts` — command contract and the legal lifecycle
  transition table (`accepted → transmitted → acknowledged → verified`).
- `shared/device/engine.ts` — validation gates, state machine and hash-chained
  audit log.
- `shared/device/service.ts` — composition root; the only path a capability can
  take into the registry.
- `shared/device/adapters/` — Bluetooth, USB/ADB, Infrared and Browser
  boundaries. Every call returns an explicit result; none throws.
- `shared/device/gatt.ts` — **M0.7.1** GATT discovery contract: the native
  observation shape, the property→capability mapping, UUID normalization,
  category inference and the payload validator. Capabilities are derived only
  from characteristics the platform actually reported.
- `modules/recoder-device/` — native `RecoderDevice` module, Kotlin and Swift.
  **M0.7.1** adds a real GATT discovery path (`GattDiscovery.kt` /
  `GattDiscovery.swift`): a bounded BLE scan with optional service enumeration.
  GATT *command execution* (read/write/subscribe) remains unimplemented.
- `app/(tabs)/devices.tsx` — Device Center: adapter status, permission state,
  discovery, diagnostics and an honest empty state.

Architecture: `docs/m0.7-device-capability-architecture.md`.
Security review: `docs/m0.7-security-review.md`.

### M0.7.1 — Bluetooth GATT discovery

The Bluetooth adapter now has a real discovery path behind the M0.7 boundary:

```
BluetoothAdapter.discoverGatt()
  → native discoverGatt()          (Kotlin BLE scan / CoreBluetooth central)
  → GattDiscoveryResult            (status + raw observations)
  → sanitizeObservations()         (untrusted bridge payload is validated)
  → toDeviceProfiles()             (observation → capability model)
  → DeviceRegistry                 (duplicate detection, provenance gate)
```

Every failure mode is distinct and none of them looks like success:

| Condition | Result |
|---|---|
| No native module in this build | `ADAPTER_UNAVAILABLE` / `NATIVE_MODULE_ABSENT` |
| Module predates M0.7.1 | `M0_7_NOT_IMPLEMENTED` / `GATT_DISCOVERY_NOT_IN_MODULE` |
| Web runtime | `PLATFORM_UNSUPPORTED` |
| Scan permission not granted | `PERMISSION_DENIED` |
| Bluetooth turned off | `ADAPTER_UNAVAILABLE` / `GATT_BLUETOOTH_OFF` |
| Platform cannot scan | `PLATFORM_UNSUPPORTED` |
| Native scan failed | `ADAPTER_UNAVAILABLE` / `GATT_DISCOVERY_FAILED` |
| Malformed native payload | `ADAPTER_UNAVAILABLE` / `MALFORMED_NATIVE_RESULT` |
| Scan ran, found nothing | `ok: true`, empty list — the only honest "none nearby" |

A device with no readable characteristic acquires **no** capability. A device
whose services could not be enumerated is `unverified`, not `verified`.

### M0.7 verification status

JavaScript is verified: `tsc --noEmit` clean, `eslint` clean, `vitest run`
**189 passed / 1 skipped** (56 pre-existing + 66 device + 67 GATT discovery).
`python3 -m unittest tests.test_ios_app_scheme` — **20 passed**.

Native compilation is evidenced by CI, not by this sandbox: there is no Android
SDK, `ANDROID_HOME`, Xcode or CocoaPods here, so the Kotlin and Swift sources
are uncompiled locally. `native-build.yml` is the mechanism that produces that
evidence. Physical-device validation is **NOT VERIFIED** — no Bluetooth, USB,
ADB or IR hardware was exercised, and nothing here claims physical-device
support.

## Run locally

```bash
pnpm install
pnpm build:editor
pnpm check
pnpm lint
pnpm test
pnpm build
```

The app remains an Expo/React Native project. The device-native runtime requires a development client generated with Expo prebuild; Expo Go and web intentionally report the capability as unavailable rather than silently selecting the old remote simulator.

## Device-native architecture

- `shared/recoder.ts` defines the platform-neutral execution and local-server contracts.
- `lib/runtime/native.ts` selects the `RecoderRuntime` Expo native module and enforces the 5-second / 64-KB limits.
- `modules/recoder-runtime/ios/RecoderRuntimeModule.swift` creates a non-persistent `WKWebView` execution context and a 127.0.0.1 `NWListener` server.
- `modules/recoder-runtime/android/.../RecoderRuntimeModule.kt` uses an application-owned WebView for JavaScript and a loopback `ServerSocket` for preview hosting. It does not execute arbitrary downloaded ELF files.
- The app screen passes the selected project file content to the native runtime and passes the actual project files to the local server. The preview is a separate WebView loaded from the returned loopback URL.

The execution WebView has no access to the trusted Recoder UI WebView, uses a non-persistent data store, and is disposed after completion, cancellation, or timeout. Executed JavaScript can currently access network APIs; network-off-by-default is a future security improvement, not an existing capability. This is application sandboxing and context separation, not hostile-code OS isolation. There is no package manager, npm/pip installation, Node.js compatibility layer, LAN binding, public server, cloud execution, or background development server.

## Verification status

Automated verification on the sandbox passed:

- `pnpm check`
- `pnpm test` — 56 passed, 1 existing skipped
- `pnpm lint`
- `pnpm build`
- `pnpm build:editor`

`npx expo prebuild --no-install` completed and Expo autolinking discovered `@recoder/runtime` for both platforms. The required Android command, `cd android && ./gradlew :app:assembleDebug`, resolved the SDK 57 toolchain (`compileSdk 36`, `targetSdk 36`, Kotlin `2.1.20`) but could not start compilation because this sandbox has no Android SDK or `ANDROID_HOME`. Xcode, CocoaPods, and iOS simulator tooling are not installed here. Therefore native compilation is **NOT VERIFIED**, and physical iPhone 13 / Android validation is **NOT VERIFIED**.

## Safety boundary

Project files are sent only to the native runtime module. Each preview server has a cryptographically random token, requires that token on every request, accepts only relative project paths, rejects absolute/encoded traversal and Windows-style separators, and binds to 127.0.0.1. Request parsing and connections are bounded, and shutdown closes the listener. Execution has a bounded timeout, a two-session concurrency cap, ordered live stdout/stderr delivery, and explicit output truncation; cancellation destroys the WebView context. The implementation does not claim OS-level isolation from hostile code.

## Remediation closure state

F-01 through F-10 remain addressed in source. This round closes F-11 through F-18: iOS evaluation no longer uses `MainActor.assumeIsolated` and gates continuation completion exactly once; iOS enforces two active execution contexts and eight active preview connections; both platforms normalize completed/failed/timed-out/cancelled results; timeout classification uses a structured code; Android wraps source with JSON-safe escaping; terminal session retention is bounded; and shared TypeScript limits cover execution, output, request, and preview-connection budgets. Platform-independent regression coverage now reports 56 passing tests. Native compilation and simulator/device execution remain **NOT VERIFIED** because the required Apple and Android toolchains are unavailable in this environment. The authoritative audit text was not present as a repository file or PR review artifact; the remediation order was used as the finding-to-source mapping.

## Next step

Generate an Expo development client with `npx expo prebuild`, run the app on an iPhone 13 and a modern Android emulator/device, and record the acceptance checklist with one of `VERIFIED ON DEVICE`, `VERIFIED IN SIMULATOR/EMULATOR`, or `NOT YET VERIFIED` for every native criterion. Resolve any Swift/Kotlin compile or WebView behavior issues before expanding scope.
