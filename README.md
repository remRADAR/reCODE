# reCODE — RADAR Development Workstation

reCODE is the **desktop-first development workstation for RADARCharts by REM**. Its target experience unifies the RADARMatrix IDE/compiler and RADARMatrix AI agent, a real Chromium-based browser, GitHub, and one shared project workspace. Mobile is a companion surface; the existing Expo native JavaScript runtime remains a useful bounded mobile capability.

## Product architecture

- **RADARMatrix is the authority layer** for agent intelligence, routing, memory, authentication, workspace permissions, approvals and audit. reCODE must not create a competing AI brain.
- **RADARMatrix supplies the IDE and agent**. The existing Matrix IDE/editor and actual authenticated agent/workspace APIs are to be integrated; capabilities must be verified before being presented as available.
- **Freebuff2 is a reference**, not a complete private desktop product or a substitute for RADARMatrix. Its reusable desktop/browser patterns require code, dependency, licensing and security review.
- **Chromium is a first-class host requirement.** A basic WebView is not the desktop browser. Extension support must be verified against a real Chromium host and published compatibility matrix.
- **One project context** must be shared across editor, terminal, browser automation, GitHub and the RADARMatrix agent.

The authoritative architecture, integration boundaries, verified current-state constraints and release gates are documented in [docs/PLATFORM_ARCHITECTURE.md](docs/PLATFORM_ARCHITECTURE.md).

## Current implementation status

The current repository still contains an Expo/React Native application and a bounded device-native JavaScript execution/loopback-preview capability. It does **not** yet constitute the completed desktop workstation described above. General-purpose Node.js/package installation, isolated desktop compiler execution, a full Chromium extension host and end-to-end RADARMatrix agent operations remain delivery gates. Do not describe planned capabilities as implemented.

## Existing mobile implementation

The mobile application runs user JavaScript in an application-owned WebView, serves the active project over loopback, and renders the preview in a separate WebView. The application-private workspace persists across restarts. Native runtime execution is available only in a development client generated with Expo prebuild; Expo Go and web report the capability as unavailable rather than silently selecting the old remote simulator.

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

## RADARMatrix server-side bridge

The backend exposes a founder-only, read-only bridge to the existing RADARMatrix workspace API:

- `GET /api/matrix/status`
- `GET /api/matrix/projects`
- `GET /api/matrix/tree/:projectId`
- `GET /api/matrix/file/:projectId?path=...`

Configure `RADARMATRIX_API_BASE` and `RADARMATRIX_API_KEY` as server-side secrets, and set `OWNER_OPEN_ID` to the exact authenticated founder account identifier. The bridge rejects non-founder sessions, requires HTTPS for non-local upstreams, never returns project root paths, and never sends the Matrix key to the browser. If any required setting is absent, it fails closed with a 503 response.

This first bridge is intentionally read-only. It does not expose file writes, terminal commands, Git mutations, extension installation, agent tool execution, or approvals. Matrix workspace access also depends on valid `RADARMATRIX_WORKSPACE_ROOTS` configuration in the Matrix API service. Do not mark the IDE as connected until the upstream status confirms it.
