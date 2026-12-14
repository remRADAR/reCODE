# RC-M05-01 Evidence Checklist

- [x] Application starts successfully on the local Metro/API runtime; physical native startup is not tested.
- [x] User can create a project in the implemented workspace UI.
- [x] User can create and edit a source file in the implemented workspace UI.
- [ ] Changes survive an actual application restart; persistence is implemented and covered by storage design, but restart was not manually verified.
- [ ] File import/export works on a validated physical platform; adapters are implemented, but physical file-flow verification was not performed.
- [ ] Editor keyboard, clipboard, selection, scrolling, and accessibility are usable on a physical device; not tested.
- [x] A bounded simulated-disposable execution session can be established by an authenticated owner or explicitly gated loopback development mode.
- [x] Simulated output streams to the mobile interface through polling.
- [x] Session cancellation works and is owner-scoped.
- [x] Execution is bounded, output-limited, expiry-limited, concurrency-capped, and explicitly labeled simulated; it is not production isolation.
- [x] No credentials are exposed to client source; authenticated API requests use session credentials.
- [x] Automated checks pass, including editor bridge, HTTP security, workspace, CORS, and execution tests.
- [x] Startup/runtime smoke evidence, security limitations, known defects, and M1 recommendations are documented.

## Audit remediation status

- [x] AUD-M01: Execution routes admit no more than 8 KB before route handling; global parsers are capped at 1 MB.
- [x] AUD-I01: Public-repository GitHub Actions workflow added with frozen install, required checks, build, and generated-bundle diff verification. Each closure commit must retain its own successful run evidence.
- [x] AUD-M04: Snapshot/import limits, failed-save preservation, retry semantics, and user-facing persistence errors are implemented and tested.
- [x] AUD-M03: Production refuses local fallback; development fallback is explicit, same-host loopback only, warned at startup, and counted on activation.
- [x] AUD-M02: Raw socket-IP and authenticated-owner rate limits are separate from session concurrency; authentication writes are throttled.
- [x] AUD-L01: Editor and execution output limits use UTF-8 byte accounting with multibyte tests.
- [x] AUD-L02: Native-side editor size rejection occurs before injection and surfaces a typed visible error.
- [x] AUD-L05: Project and file identifiers use runtime random UUIDs with a fallback and rapid-creation tests.
- [x] AUD-L06: Export temporary files are cleaned up and unavailable sharing surfaces an explicit error.
- [x] AUD-I03: Expiry, concurrency, output-cap, malformed UUID, oversized metadata, and rate-limit tests are included.
- [x] AUD-R01: IP/owner rate-limit memory is bounded to 10,000 keys, prunes inactive entries, and never evicts active keys to admit new cardinality.
- [x] AUD-R02: Save attempts are sequence-aware; stale failures cannot replace a newer successful save or clear newer error state.
- [x] AUD-R03: Reported import size is checked before reading, with a second UTF-8 check after reading and missing metadata handled conservatively.
- [x] AUD-R04: Authentication throttle reservations occur before database awaits, concurrent first reservations collapse to one write, and failed writes release the reservation.
- [x] AUD-R07: Native workspace adapters configure Expo Crypto `randomUUID()`; platform-neutral and Web Crypto/random fallbacks remain available.

## Accepted M1 deferrals

- [ ] AUD-L03: Full-document replacement, cursor/selection preservation, and incremental editor updates.
- [ ] AUD-L04: WebView readiness fallback and stronger initialization-failure handling.

## Outstanding validation

Physical iPhone 13 and physical Android validation remain unperformed. The simulated execution proof must not be described as secure production isolation. A real isolated execution provider, device evidence, restart testing, native import/export testing, AUD-L03, and AUD-L04 remain M1 work.

---

# M0.7 — Device Capability & Hardware Foundation

Branch: `m0.7/device-capability-foundation`. Architecture: `docs/m0.7-device-capability-architecture.md`. Security: `docs/m0.7-security-review.md`.

## Delivered

- [x] Platform-neutral device model (`shared/device/types.ts`): stable id, name, manufacturer, category, connection type, platform, protocols, services, capabilities, permissions, connection state, last discovery, verification state.
- [x] Capability provenance gate: `protocol-discovered` / `verified-profile` / `user-confirmed`, each requiring a matching evidence source. No capability can be registered without evidence.
- [x] Device registry with duplicate detection by adapter + transport reference, and merge-on-rediscovery that never forks a device.
- [x] Command contract and lifecycle state machine (`accepted → transmitted → acknowledged → verified`) with a legal-transition table that forbids shortcuts.
- [x] Command engine with six ordered validation gates and a hash-chained audit log.
- [x] Four adapter boundaries: Bluetooth, USB/ADB, Infrared, Browser — each total and non-throwing.
- [x] Native `@recoder/device` module: Kotlin and Swift implementations that probe the real platform and report `implemented: false` for every transport.
- [x] Device Center UI (`app/(tabs)/devices.tsx`) with adapter status, permission chips, disabled discover actions, diagnostics and an honest empty state.
- [x] 66 new regression tests; full suite 122 passed, 1 skipped.
- [x] CI: device-contract job added to `ci.yml`; `native-build.yml` extended to the M0.7 branch.

## Not verified

- [ ] **Native compilation.** No Android SDK, `ANDROID_HOME`, Xcode or CocoaPods in the build environment. Kotlin and Swift sources are uncompiled. `native-build.yml` is the mechanism; its run on this branch is the evidence.
- [ ] **Physical device validation.** No Android or iOS hardware available. Nothing in M0.7 claims physical-device support.

---

# M0.7.1 — Bluetooth GATT Discovery

Branch: `m0.7/device-capability-foundation` (same branch, follow-on commit).

## Delivered

- [x] `shared/device/gatt.ts` — GATT discovery contract: `GattObservation`, `GattService`, `GattCharacteristic`, `GattDiscoveryResult`, the property→capability mapping, UUID normalization, category inference, and a payload validator for the untrusted bridge result.
- [x] `BluetoothAdapter.discoverGatt()` — real discovery path behind the M0.7 boundary, with a distinct result for every failure mode (see README table).
- [x] `modules/recoder-device/android/.../GattDiscovery.kt` — real BLE scan (`BluetoothLeScanner`) with bounded timeout, permission gate, and optional GATT service enumeration over `connectGatt`.
- [x] `modules/recoder-device/ios/GattDiscovery.swift` — real CoreBluetooth central scan with authorization gate, `NSBluetoothAlwaysUsageDescription` check, and optional service/characteristic enumeration.
- [x] `discoverGatt` registered on both native modules; `implemented: true` for the Bluetooth adapter on both platforms (discovery only).
- [x] Capabilities derived **only** from characteristics the platform reported; a device with no readable characteristic gets no capability.
- [x] 67 new GATT discovery tests; full suite 189 passed, 1 skipped.
- [x] 20 new `ios_app_scheme.py` unit tests; new `ios-scheme-selection` CI job.
- [x] CI: `device-contracts` job now also runs the GATT suite.

## Not verified

- [ ] **Native compilation of the new GATT sources.** No local Android SDK / Xcode. `native-build.yml` on this branch is the evidence.
- [ ] **Physical-device GATT discovery.** No BLE peripheral was scanned. The discovery path is exercised against an injected native fake, not a radio. Nothing here claims physical-device support.

## Deferred to M0.8

- [ ] GATT command execution (read / write / subscribe) — the catalogue entries remain `implemented: false`.
- [ ] Replace the FNV-1a-64 audit chain with HMAC-SHA256 keyed from the platform keystore (S-06).
- [ ] Session-scope `CommandEngine.get` (S-09).
- [ ] Cap registry size and rate-limit discovery (S-08).
- [ ] Allow-list `adb.shell` subcommands instead of deny-listing metacharacters (S-05).
- [ ] Drive runtime permission prompts from the Activity (S-03).
- [ ] Browser extension host.
- [ ] Bluetooth SPP transport and the full command catalogue.
- [ ] Infrared code database and encoder.
- [ ] ADB command execution.
- [ ] Fastboot / firmware flashing.
