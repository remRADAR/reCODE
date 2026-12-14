# M0.7.2 — GATT read/write/subscribe execution

Branch: `m0.7/device-capability-foundation` · PR #6 (open, **not merged**)
Head at time of report: `0515d65`

---

## 1. What was built

### Shared contract — `shared/device/gatt-command.ts`

| Export | Purpose |
|---|---|
| `planGattCommand` | Decides whether an operation may be dispatched, using **only** discovered evidence |
| `terminalStateForOutcome` | Maps a native result onto the command lifecycle |
| `isWellFormedOutcome` | Validates the native payload before it is trusted |
| `characteristicSupports` | The property gate |
| `capabilityForOperation` / `propertiesForOperation` | The operation ↔ capability ↔ property mapping |

**The anti-invention gate.** A read is executable only if the discovered
characteristic reported `read`; a write only for `write` / `write-no-response` /
`authenticated-signed-writes`; a subscribe only for `notify` / `indicate`. There
is no hard-coded device table and no assumption that a characteristic supports an
operation because the operation is common.

Refusal codes are distinct and machine-readable, so the UI can say exactly which
piece of evidence was missing:

`UNKNOWN_OPERATION` · `DEVICE_NOT_REGISTERED` · `DEVICE_NOT_ENUMERATED` ·
`SERVICE_NOT_DISCOVERED` · `CHARACTERISTIC_NOT_DISCOVERED` ·
`OPERATION_NOT_SUPPORTED_BY_CHARACTERISTIC` · `CAPABILITY_MISSING` ·
`WRITE_VALUE_REQUIRED` · `WRITE_VALUE_NOT_BASE64` · `WRITE_VALUE_TOO_LARGE` ·
`VALUE_NOT_ALLOWED`

### Evidence survives discovery

`DiscoveredCharacteristic` and `DiscoveredService.characteristicDetails` were
added to `types.ts`, and `gatt.ts` now records the reported properties. Before
this, the profile recorded *that* a characteristic existed but not *what it could
do*, so no operation could be planned against it. `characteristicDetails` is
optional, so a profile serialized before M0.7.2 still validates — and when it is
absent, no operation can be planned, which is the safe default.

### Lifecycle

```
accepted → transmitted → acknowledged → verified
```

`verified` is reachable **only** through `acknowledged`. A native call that
returns without the platform acknowledging the operation is a **failure**
(`NOT_ACKNOWLEDGED`), not a success. A read that acknowledged but returned no
value is a failure (`READ_RETURNED_NO_VALUE`). An acknowledged outcome with no
evidence is a failure (`EVIDENCE_REQUIRED`).

**Transition-table change.** `transmitted → permission-denied` and
`transmitted → unsupported` are now legal. A permission revoked between dispatch
and execution, or a characteristic the platform itself rejects, is a real
outcome that arrives after transmission. Previously the state machine refused
those transitions, which would have silently dropped a genuine failure.

### Native

| Platform | File | What it does |
|---|---|---|
| Android | `GattCommand.kt` | `BluetoothLeScanner`-independent `connectGatt` + `readCharacteristic` / `writeCharacteristic` / CCCD `writeDescriptor` |
| iOS | `GattCommand.swift` | `CBCentralManager` + `readValue` / `writeValue` / `setNotifyValue` |

Both:
- re-check the characteristic's own property mask **independently** of the JS
  planner — a second gate, so a native call is never issued against a
  characteristic that cannot serve it;
- bound the operation by the caller's timeout (clamped 1–30 s) and always close
  the GATT client / disconnect the peripheral, so a silent peripheral cannot leak
  a connection;
- re-check the runtime permission at entry and return `permission-denied`, never
  a silent no-op;
- never log the transport address;
- report `acknowledged = false` when the platform did not confirm the operation.

`executeGatt` is registered in both `RecoderDeviceModule.kt` and
`RecoderDeviceModule.swift`, returning the same six keys: `status`, `detail`,
`value`, `acknowledged`, `evidence`, `elapsedMs`.

### Device Center

- `shared/device/gatt-view.ts` — pure mapping from `DeviceProfile` to a view
  model. Three states: `enumerated`, `not-enumerated`, `unavailable`.
- `components/device/gatt-panel.tsx` — renders services, then characteristics,
  with the properties the platform reported. Each operation is either available
  or visibly marked `unavailable` **with its reason inline**.
- `app/(tabs)/devices.tsx` — wired in; the result line shows the lifecycle state,
  never "done" because a button was pressed.

A device that was never enumerated renders as `not-enumerated` with an empty
service list. It is never shown as verified.

---

## 2. A real defect found: the iOS module was never compiled

**This is the most important finding of this milestone.**

`modules/recoder-device` had **no `.podspec`**. `expo-modules-autolinking`
resolved it for Android (via `expo-module.config.json` + `android/build.gradle`)
but returned `null` for Apple. The iOS build therefore reported
`BUILD SUCCEEDED` while never compiling `RecoderDeviceModule.swift`,
`GattDiscovery.swift` or `GattCommand.swift`. The app built; the native module
was simply absent from it.

Evidence: the iOS build log for `2e83e53` contains **zero** occurrences of
`GattCommand`, `GattDiscovery` or `RecoderDevice`, and the CocoaPods install list
has no `RecoderDevice` entry. The Android log for the same commit contains
`> Task :recoder-device:preBuild` and five `GattCommand.kt` compiler warnings —
Android was genuinely compiling it.

**Fix:** `modules/recoder-device/ios/RecoderDevice.podspec`.

The podspec must live in a **subdirectory**, not the module root. The Apple
resolver's `listFilesInDirectories` filters `entry.isDirectory()`, so a
root-level podspec is silently ignored — I wrote one at the root first and
confirmed it resolved to nothing before moving it.

Verified locally:

```
$ npx expo-modules-autolinking resolve --platform apple | grep -A8 RecoderDevice
  podName: 'RecoderDevice',
  podspecDir: '/workspace/recode/modules/recoder-device/ios'
  swiftModuleNames: [ 'RecoderDevice' ],
  modules: [ { name: null, class: 'RecoderDeviceModule' } ],
```

This means **every earlier "iOS compile PASS" claim in this project was
overstated**: the app compiled, but the module under test did not. That is
corrected here.

---

## 3. Verification

### JavaScript — local, on `0515d65`

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **238 passed, 1 skipped** |
| `npx expo lint` | clean |
| CI guard (`implemented: true` in catalogue) | none present |
| CI guard (`available: true` in browser adapter) | none present |

New tests: **49** in `tests/gatt-command.test.ts`.

Coverage: operation↔property mapping; refusal when the property is absent;
refusal for an unenumerated device, an unregistered device, an undiscovered
service and an undiscovered characteristic; base64 validation; malformed native
payloads; every native failure status; `verified` only after an acknowledged real
value; `NOT_ACKNOWLEDGED`; `READ_RETURNED_NO_VALUE`; `EVIDENCE_REQUIRED`;
permission denial both before dispatch and from the platform; connection loss;
a throwing native call; a device the adapter never observed; audit entries for
both verified and refused attempts; audit chain integrity across mixed outcomes;
session scoping; and the view model's four states.

### CI — `0515d65`

| Job | Conclusion |
|---|---|
| `verify` | **success** |
| `device-contracts` | **success** |
| `ios-scheme-selection` | **success** |
| `e2e` | **failure** — pre-existing on `main` (run `49227190640` @ `cd69e9b` also fails; 6 `TQA-WEB-*` workbench tests, untouched by this branch) |
| `android-debug-compile` | **still running** at report time |
| `ios-simulator-compile` | **queued** at report time |

### Native compilation — reported separately

- **Android, `2e83e53`: PASS.** `GattCommand.kt` compiled; five deprecation
  warnings only (`BluetoothGattCharacteristic.value` and
  `writeCharacteristic(characteristic)` are deprecated on newer SDKs — they still
  work and are the only API available below API 33).
- **iOS, `2e83e53`: the app built, but the module was NOT compiled** — see §2.
- **iOS, `0515d65`: UNCONFIRMED.** This is the first commit on which the Swift
  module is actually part of the build. The job was still queued when this run's
  waiting budget ran out. I have not seen it compile.

---

## 4. Confirmed vs unconfirmed

**Confirmed**
- The shared contract, the lifecycle and the audit log behave as described —
  238 local tests, and `verify` green in CI.
- Android compiles the new Kotlin.
- The iOS module now resolves for autolinking (verified locally with the
  resolver, not inferred).
- `e2e` failure is pre-existing on `main`.

**Unconfirmed**
- Whether the Swift module compiles once it is actually in the build. The
  podspec is new and has never been through a full iOS build.
- Whether `RecoderDeviceModule.swift`'s `AsyncFunction("executeGatt")` signature
  matches the Expo Modules API in this SDK version — it follows the same pattern
  as the existing `discoverGatt`, but that pattern has never been compiled either.

**Not claimed**
- **No physical-device evidence.** No BLE peripheral was scanned, read, written
  or subscribed to. The discovery and execution paths are exercised against an
  injected native fake, not a radio. Native GATT behaviour is verified by
  compilation only.
- No runtime success of any GATT operation on real hardware.

---

## 5. Scope

Not merged. Not deployed. No repository permission changed. No browser extension
host, Bluetooth command catalogue, IR database, ADB execution or firmware
flashing — those remain later milestones, and this work is what makes them
independent and testable.
