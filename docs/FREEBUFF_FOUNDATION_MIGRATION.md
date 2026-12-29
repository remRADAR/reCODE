# reCODE Freebuff Foundation Migration

## Objective

Replace the Manus-generated application/runtime assumptions with a reCODE-owned workstation while retaining RADARMatrix as the authoritative agent brain. This migration is performed on an isolated branch; it does not alter production or merge the existing release-readiness work.

## Freebuff source and integration boundary

- Upstream: https://github.com/CodebuffAI/freebuff
- License: Apache-2.0 (review the upstream LICENSE and NOTICE before copying source).
- Relevant public components: `sdk/`, `common/`, `agents/`, `packages/agent-runtime/`, `packages/code-map/`, and `packages/llm-providers/`.
- The upstream public repository is a source mirror, not a complete hosted product. Its contributing guide explicitly excludes private backend, database, billing, deployment, and secret-management code.
- The public `@codebuff/sdk` usage guide requires a Codebuff API key. Do not treat that SDK as the Freebuff no-key hosted model service, and do not make it a mandatory reCODE dependency.
- Programmatic agent definitions may execute generator code in-process. Only reviewed, pinned, first-party reCODE agent definitions may be enabled; registry-provided executable agents must not be trusted by default.

## Preserved reCODE capabilities

The migration must preserve and verify the existing workstation capabilities rather than replace them with mock UI:

- CodeMirror editor and project/file navigation
- Confined terminal execution and project-root boundaries
- Browser host and browser automation approval flow
- Integration registry, audit events, and approval decisions
- RADARMatrix project, agent, and API bridge
- Founder-only access and server-side secrets

## First migration slice applied

1. Replaced the Manus-derived native bundle identifier with the reCODE-owned `com.remradar.recode` identity.
2. Replaced the Manus deep-link scheme with the stable reCODE-owned `recode://` scheme.
3. Replaced the remote Manus CDN logo reference with the repository's local reCODE app icon.
4. Removed browser-public OAuth portal, OAuth API, and Manus project ID injection from Expo public runtime configuration.
5. Removed the environment-loader mapping that copied `OWNER_OPEN_ID` into `EXPO_PUBLIC_OWNER_OPEN_ID`. Owner identity must never be exported into browser bundles.

## Required next implementation slices

### A. Independent founder authentication

- Implemented reCODE-owned founder password authentication with scrypt verification and signed eight-hour HttpOnly sessions.
- The workstation frontend now has a founder-only password gate and sign-out control.
- No public registration, guest access, shared default password, or production development fallback.
- Login is rate-limited, checks browser Origin, and uses Secure/SameSite=Strict cookies on HTTPS.
- Workstation, execution ownership, RADARMatrix bridge, and tRPC context now use the founder principal.
- Remaining: verify login/logout and 401 behavior in a real deployed browser; review the in-memory rate limiter for multi-instance production.

### B. Remove Manus server/runtime coupling

- Replace `server/_core/sdk.ts` OAuth exchange and user-sync behavior with the reCODE session verifier.
- Replace `server/_core/oauth.ts` callback/session routes with reCODE founder-auth endpoints.
- Remove Manus-only types, scheduled-task identity assumptions, Forge endpoint fallbacks, storage proxy dependencies, notification calls, and Manus-specific cookie names where no longer used.
- Preserve generic features only when their replacement has a verified implementation and tests.

### C. Freebuff-derived agent runtime

- Select and vendor only the required upstream runtime modules under a clearly attributed directory; do not import the entire CLI or desktop product into the server.
- Pin the upstream commit and preserve Apache-2.0 license/NOTICE attribution.
- Adapt runtime tool execution to reCODE's approval registry and confined execution gateway.
- Disable remote executable agent registry loading by default; use local reviewed agents.
- Route model/agent authority through RADARMatrix. Freebuff-derived orchestration must not silently become a second competing brain.

### D. Acceptance and release gates

- TypeScript check, unit tests, workstation build, Docker build and CI all pass.
- `/api/health` returns 200.
- Founder login succeeds; logout invalidates the session.
- Unauthenticated workstation and all protected APIs return 401.
- A non-founder account is denied.
- No secret, owner identity, credential hash, or session token appears in browser bundles, source maps, logs, or client network responses.
- RADARMatrix connectivity is tested against the configured server-side API.
- Production deployment and merge require a separate explicit authorization.

## Environment contract for the new auth slice

The founder-auth implementation uses server-only variables `RECODE_OWNER_PASSWORD_HASH`, `RECODE_SESSION_SECRET`, and `RECODE_OWNER_ID`. Generate the password hash with `node scripts/generate-founder-password-hash.mjs` and the session secret locally. Do not add placeholders or commit secrets. The application fails closed when required auth configuration is absent.


## Pinned Freebuff source review

- Repository: https://github.com/CodebuffAI/freebuff
- Reviewed public snapshot: `1ed6c29849026b25a06fd1a590f52001595b74de` (2026-12-29).
- License reported by GitHub: Apache-2.0. No upstream source files are copied by this cleanup slice, so the upstream license/NOTICE must be included if code is vendored later.
- The snapshot is a Bun 1.3.14 monorepo. Its `@codebuff/agent-runtime` workspace package is private and resolves source files from its own workspace; its declared runtime dependencies include AI SDK 7, `zod-from-json-schema`, and Lodash. It is not a self-contained published Node package that can safely be dropped into this pnpm application.
- The public `@codebuff/sdk` is a different integration surface and requires a Codebuff API key. It is not the no-key hosted model catalog.
- Integration decision: do not add an unpinned Git dependency, install the full desktop/CLI product, or make a Codebuff credential mandatory. First build a small, testable adapter seam in reCODE; then vendor only the required runtime modules at this exact upstream commit, with retained Apache-2.0 attribution, explicit dependency pinning, and the runtime's transitive import graph accounted for.
- Security decision: Freebuff programmatic agent definitions can execute generator code in-process. Registry-supplied executable definitions remain disabled; only local reviewed definitions may run, and all filesystem/process/browser tools must be mediated by the reCODE approval gateway and confined workspace.
- Authority decision: model calls and final agent authority continue through RADARMatrix. Freebuff supplies orchestration/runtime mechanics only; it does not become a second autonomous brain.

## Legacy workbench removal slice

- Removed the old standalone agent client, its Python proxy, and its starter metadata.
- Removed the obsolete navigation item, sidebar pane, configuration modal, script import, and shell boot hooks.
- Preserved the RADARMatrix pane and live-browser functionality.
- Added `tests/legacy-manus-removal.test.ts` as a regression guard.
- The separate server-side Forge-backed storage, notification, heartbeat, and data API modules have not yet been replaced or removed; their consumers must be mapped before changing those contracts.


## Server-side legacy provider cleanup

The second server cleanup slice removes unused Manus/Forge-specific scaffolding rather than leaving dormant endpoints that imply unsupported capabilities:

- Removed the unused local LLM wrapper that depended on the Forge base URL and key.
- Removed the unused legacy image generation, voice transcription, generic data API, heartbeat scheduler, storage helper, and storage proxy modules. Their definitions had no active callers in the reCODE application; image storage was only called by the removed image helper, and the proxy was not mounted by the server.
- Removed the Forge-backed owner-notification procedure; the remaining system router exposes only its health query.
- Removed Forge fields and Manus OAuth/project variables from `.env.example` and the server environment map.
- The workstation continues to use the server-side RADARMatrix client for AI reasoning and Matrix-governed tool approvals.

This intentionally retires unconfigured template-only capabilities instead of silently preserving dead integrations. New image, audio, storage, notification, or scheduling providers must be added as explicit adapters with tests and server-only credentials; they are not supplied by this migration.
