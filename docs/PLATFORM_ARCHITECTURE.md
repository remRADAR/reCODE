# reCODE Platform Architecture

**Status:** Architecture baseline — implementation not yet complete  
**Decision:** RADARMatrix is the authoritative IDE/agent source; reCODE is the desktop-first application and integration layer; Freebuff2 is a reference for desktop/browser patterns only.

## 1. Product definition

reCODE is the RADARCharts by REM development workstation: a desktop-first environment that unifies project editing, real code execution, an integrated Chromium browser, GitHub, and the RADARMatrix AI agent in one coordinated workspace. Mobile remains a companion surface and may retain the current device-native JavaScript runtime.

This is not a second independent AI product, a generic mobile code editor, or a forked Freebuff product.

## 2. Source-of-truth boundaries

| Capability | Authoritative source | reCODE responsibility |
|---|---|---|
| Agent identity, routing, memory, permissions, approvals and audit | RADARMatrix | Authenticate and consume its governed APIs; never create a competing agent brain |
| IDE/editor UI and existing Matrix workbench behavior | RADARMatrix `apps/matrix-console/src/ide` | Integrate/adapt the real editor and workspace surface; preserve attribution and source boundaries |
| Workspace and project operations | RADARMatrix Matrix API/workspace service, subject to verified capability status | Bind editor, agent, terminal and GitHub to one project identity and file context |
| Desktop shell and browser interaction patterns | Freebuff2 public repository, selectively | Reuse patterns only after license, dependency, runtime and security review |
| Browser process and extension runtime | A dedicated Chromium-based desktop host to be selected and implemented | Own lifecycle, profiles, tabs, extension installation, permissions and browser automation |
| Brand/design system | RADARSite / remRADAR design tokens | Apply black/white/silver foundation; command-prompt mark with green command/input marks |

Freebuff2's public repository is not the complete private desktop product. Its cloud-browser contracts, browser-use automation and browser-profile metadata do not themselves provide a native Chromium host or a complete Chrome extension runtime.

## 3. Verified current-state constraints

The following are confirmed by source inspection and must not be represented as completed features:

- reCODE currently identifies itself as an Expo/React Native mobile IDE. Its native runtime runs bounded JavaScript in an application-owned WebView and serves a loopback preview.
- reCODE documents no npm/pip package installation, Node.js compatibility layer, cloud execution, public server or background development server.
- reCODE's current E2E suite reports six failures in editor workbench, marketplace, debugger session, debugger controls, GitHub pane and extensions pane. Two cases are gated: the separate `recoderd` activation artifact and live AI provider access.
- The standalone `workbench/` is a browser-native prototype with its own CodeMirror-like editor/workspace state in `localStorage`. Its `run test` / `run build` commands are simulations, not host compiler invocations; its Git pane describes a virtual repository. This must not be confused with the RADARMatrix IDE.
- `workbench/radarmatrix.js` currently assumes an `/mcp` JSON-RPC gateway and `/v1/chat/completions` endpoint, while the inspected Matrix Console client uses `/api/chat` and `/api/plan`; no `/v1/chat/completions` route was found in the Matrix API. Reconcile or retire this legacy client instead of treating its advertised nine tool contracts as proof of live tool execution.
- The current Matrix IDE API already defines `/api/workspace/status`, `/api/workspace/projects`, `/api/workspace/tree/:projectId`, `/api/workspace/file/:projectId`, `/api/workspace/git/:projectId`, and `/api/workspace/terminal`. These should be capability-probed and reused where appropriate. The workspace terminal is explicitly a read-only allowlist, not a general compiler/shell.
- The current Matrix Console `/api/chat` invokes a verified model provider and returns a reply; `/api/plan` calls deterministic task routing. These are model inference and planning surfaces, not evidence of autonomous tool execution or an integrated agent loop.
- RADARMatrix's IDE uses CodeMirror and can connect to its authenticated workspace API, but its documented fallback is a browser-local virtual workspace. The terminal advertises remote execution only when the server exposes that capability.
- RADARMatrix's IDE extension panel explicitly manages a governed registry lifecycle; it does not download or execute extension code.
- RADARMatrix's `packages/contracts/index.d.ts` describes runtime and agent adapter interfaces as type-only/planned in the relevant sections. Agent routing and tool execution must be verified against actual runtime modules and live endpoints before being exposed as executable capabilities.
- The Matrix API source documents read/model-inference behavior and paused mutations in its service boundary. Do not infer general-purpose agent execution from the presence of a chat endpoint.
- The existing RADARMatrix workspace service and API are the first integration seam to inspect. The IDE, terminal, browser and agent must not independently invent project state.

## 4. Target runtime topology

```text
reCODE Desktop
  ├── Workspace shell (windows, tabs, panels, command palette)
  ├── RADARMatrix IDE surface
  │     ├── editor / diagnostics
  │     ├── project explorer / file operations
  │     └── terminal / task output
  ├── Chromium host
  │     ├── browser profiles and tabs
  │     ├── extension runtime and permission UI
  │     └── browser automation bridge
  ├── GitHub integration
  └── Shared project context
        ├── canonical project/workspace ID
        ├── file tree and revision state
        ├── active editor selection and diagnostics
        ├── terminal/task sessions
        └── browser tab/session references

RADARMatrix service (authority boundary)
  ├── founder authentication and workspace membership
  ├── agent routing and model invocation
  ├── tool authorization and delegated grants
  ├── approval gateway for consequential operations
  ├── governed memory and audit events
  └── workspace/project service
```

The desktop client must not receive provider secrets or bypass RADARMatrix authorization. All operations must carry an authenticated principal, workspace/project scope, request/session identifier and a least-privilege capability. Writes, command execution, external publishing, credential changes and destructive actions require the relevant policy and approval gate.

## 5. Integration contract

Before implementation, define and test a versioned contract between reCODE and RADARMatrix. Minimum resources:

- `GET /health`: service identity, version and readiness (no secret material).
- `GET /v1/capabilities`: explicit capability declarations with status values `implemented`, `connected`, `planned`, `unavailable`; no optimistic defaults.
- `GET /v1/workspaces` and `GET /v1/workspaces/:id/tree`: authenticated workspace discovery and project tree.
- `GET /v1/workspaces/:id/files/:path` and `PUT /v1/workspaces/:id/files/:path`: scoped file read/write with path normalization and audit.
- `POST /v1/sessions`: create a scoped IDE/agent/terminal session.
- `POST /v1/agent/turns`: submit a user goal with project context; stream structured events and tool activity.
- `POST /v1/tools/:tool/execute`: named, schema-validated tools only; never an unrestricted arbitrary command endpoint.
- `POST /v1/approvals` and approval verification: one-time, scoped, expiring approvals for consequential operations.
- `GET /v1/audit`: authorized audit inspection.

### Existing RADARMatrix API surface (verified in source)

The Matrix API already exposes a more limited, authenticated surface. The integration should reuse it before inventing a new protocol:

| Existing route | Current purpose | Honest capability boundary |
|---|---|---|
| `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout` | Founder session and API-key configuration status | API key/session must remain server-side; never put a long-lived Matrix bearer key in browser localStorage |
| `GET /api/health`, `GET /api/status` | Service and operational status | Health/status only |
| `GET /api/agents`, `GET /api/skills`, `GET /api/knowledge`, `GET /api/connections` | Read canonical agent/skill/knowledge/integration records | Discovery/read operations |
| `POST /api/chat` | Live model-provider response | Model inference; not an agent tool-execution loop |
| `POST /api/plan` | Deterministic task routing | Planning only; does not execute assignments |
| `GET /api/workspace/status`, `GET /api/workspace/projects`, `GET /api/workspace/tree/:id` | Registered project discovery and tree | Only roots registered on the Matrix API host |
| `GET /api/workspace/file/:id`, `PUT /api/workspace/file/:id` | Confined text file read/write | Project-root confinement and file-size limits |
| `GET /api/workspace/git/:id` | Git branch/status/log view | Read-only Git |
| `POST /api/workspace/terminal` | Confined command execution | Read-only allowlist; no general shell, package manager or compiler |
| `GET /api/extensions`, `POST /api/extensions/:id/:action` | Governed extension registry lifecycle | Registry lifecycle only; does not execute browser extensions |

The target contract above remains a proposal for missing session/agent/tool capabilities. Do not rename or proxy the current routes as though those missing capabilities already exist. The legacy reCODE workbench's assumptions of `/mcp` JSON-RPC and `/v1/chat/completions` do not match the inspected Matrix Console API client.


## 5.1 Implemented integration slice (branch: architecture/radarmatrix-desktop-workstation)

The reCODE backend now contains a founder-only server-side bridge to the existing Matrix API workspace routes:

- `GET /api/matrix/status` proxies `GET /api/workspace/status`.
- `GET /api/matrix/projects` proxies project discovery and strips host filesystem roots from the response.
- `GET /api/matrix/tree/:projectId` proxies the registered project tree.
- `GET /api/matrix/file/:projectId?path=...` proxies a bounded project-relative file read.

The bridge authenticates the reCODE session against the configured `OWNER_OPEN_ID`, stores the Matrix bearer key only in the reCODE server environment, requires HTTPS for non-local upstreams, applies an upstream timeout, and returns generic upstream failures without forwarding provider error details. It fails closed when configuration or founder authentication is missing.

This is a server integration foundation, not yet the connected IDE experience. It remains read-only and has not been live-verified against a configured Matrix API deployment. File writes, Git, terminal, agent turns/tool execution, approvals, audit UI, and the desktop Chromium host remain unimplemented or unavailable at this stage.

## 6. Desktop and browser decision

The primary product is desktop-first. The desktop host must own a real Chromium process (or a verified Chromium embedding) rather than presenting a basic WebView as a browser.

Extension support is a release gate, not a marketing label. Verify Manifest V3 service workers, extension APIs, storage, permissions, content scripts, extension updates, profile isolation and Web Store/package installation behavior. Publish an explicit compatibility matrix. Do not claim universal Chrome Web Store compatibility unless tested against the target Chromium host and extension set.

A web workbench may be offered as a remote-access surface, but it is not a substitute for the desktop host's process and extension capabilities.

## 7. Compiler and execution policy

A CodeMirror editor is not a compiler. A terminal prompt is not a shell. A UI label is not a capability.

- Select real language toolchains by supported language and target platform.
- Run builds/tests in isolated, resource-bounded workspaces or containers.
- Define network egress, filesystem, CPU, memory, time and process limits.
- Return actual stdout, stderr, exit code, artifacts and structured diagnostics.
- Report unsupported languages and unavailable runtimes explicitly.
- Keep mobile's current bounded JavaScript preview separate from desktop project execution.

No arbitrary shell or code execution may be enabled in the production Matrix API until authentication, workspace scoping, isolation, approvals, audit, cancellation and resource limits are implemented and tested.

## 8. Delivery sequence and acceptance gates

### Gate 0 — Baseline and source reconciliation
- Capture exact main SHAs and outstanding PRs in both repositories.
- Review and reconcile the existing reCODE device-capability PR and Matrix extension-host/gateway PRs; do not merge unrelated or unverified changes.
- Fix the existing six reCODE E2E failures or replace brittle tests with equivalent user-observable assertions. Keep gated tests visibly gated, not counted as passes.
- Produce a verified capability inventory from code and live service responses.

### Gate 1 — RADARMatrix integration
- Publish a versioned API contract and generated client.
- Establish founder authentication, workspace membership, capability discovery and session lifecycle.
- Bind the Matrix IDE editor to the canonical remote workspace; remove misleading local-fallback language where a remote project is expected.
- Wire the RADARMatrix agent through its actual authenticated turn/tool path, with streamed events and explicit unavailable responses.
- Prove one project context is shared by editor and agent.

### Gate 2 — Real development runtime
- Implement isolated process execution and real toolchains.
- Implement terminal session lifecycle, cancellation and output streaming.
- Add build/test/diagnostics and artifact handling.
- Prove agent changes can be built and tested in the same workspace.

### Gate 3 — Desktop Chromium and extensions
- Select the desktop host/runtime and document its platform matrix.
- Implement Chromium process lifecycle, browser profiles, tabs, downloads and safe external navigation.
- Implement extension installation, permission review, update and disable/remove flows.
- Test representative Manifest V3 extensions and publish actual compatibility results.

### Gate 4 — Unified desktop product
- Compose the IDE, browser, terminal, GitHub and RADARMatrix agent in one shell.
- Add shared project context, focus/selection context, task activity and approval UI.
- Apply RADARSite tokens and command-prompt identity.
- Preserve mobile as a companion, not the primary architecture constraint.

### Gate 5 — Release verification
- Unit, integration, security, browser, extension, compiler and end-to-end suites.
- Desktop packaging and clean-machine install tests on each supported OS.
- Verify auth boundaries, denied requests, approvals, audit trails, cancellation and isolation.
- Publish build artifacts and a capability/known-limitations report.
- No production deployment until release gates pass.

## 9. Release definition

reCODE is ready for release only when the supported desktop build installs cleanly; a user can open a persistent project, edit and save files, run real compiler/test processes, use a real Chromium browser and supported extensions, operate GitHub, and ask the RADARMatrix agent to work against the same project with scoped permissions and verified results.

A green typecheck or a rendered interface alone is not release evidence. Native mobile validation, desktop packaging, browser extension compatibility, execution isolation and live agent operations must each be reported separately.

## 10. Non-goals

- No second independent reCODE AI brain.
- No presentation of Freebuff2 as the complete source of a private desktop product.
- No fake terminal/compiler/debugger behavior.
- No unrestricted shell or arbitrary code execution in the public API.
- No claim of universal Chrome extension support without a tested compatibility matrix.
- No production merge/deploy based solely on documentation or UI completion.
