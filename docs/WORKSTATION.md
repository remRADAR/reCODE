# reCODE Desktop Workstation

**Status:** implemented and verified in this repository. Render deployment
configuration is provided (`Dockerfile` + `render.yaml`); see
[Deploy to Render](#deploy-to-render).

reCODE is the RADARCharts by REM development workstation. This document
describes the desktop-first application that now lives in `apps/workstation/`,
the server modules that back it, and exactly what is and is not implemented.

## What exists

```
apps/workstation/            Desktop-first React + Vite application
  src/App.tsx                Shell: titlebar · activity rail · sidebar ·
                             editor · agent panel · dock · status bar
  src/components/            CodeEditor (CodeMirror 6), Terminal, BrowserPanel,
                             AgentPanel, Sidebar, Icons
  src/state/                 Shared project context (store.ts) + actions.ts
  src/api/client.ts          Typed client for /api/workstation
  src/styles/                RADARCharts design tokens + shell layout

packages/contracts/          Shared, versioned contracts (zod) for every surface

server/workstation/
  auth.ts                    Founder session or gated loopback dev principal
  matrix-client.ts           The single seam to the RADARMatrix Matrix API
  execution-gateway.ts       Confined, allowlisted, no-shell process execution
  browser-host.ts            Real Chromium process over CDP: tabs, profiles,
                             navigation, history, screenshots, evaluate
  integration-registry.ts    One lifecycle for every provider + approvals + audit
  routes.ts                  /api/workstation/* HTTP surface
```

## Run it

```bash
pnpm install
pnpm build:editor
pnpm check
pnpm test
pnpm build

# build the desktop workstation
cd apps/workstation && npm install && npm run build

# run the server (serves the built workstation at /workstation)
RECODER_ALLOW_LOCAL_EXECUTION=true \
RECODE_EXECUTION_ROOTS='{"demo":"/abs/path/to/project"}' \
PORT=3000 node dist/index.js
```

Then open `http://127.0.0.1:3000/workstation/`.

For development with hot reload:

```bash
cd apps/workstation && npm run dev     # Vite on :5173, proxies /api to :3000
```

## Environment variables

Every variable is server-side. No secret is ever placed in frontend code,
browser storage or a `VITE_`/`EXPO_PUBLIC_` bundle variable.

| Variable | Required | Purpose |
|---|---|---|
| `RADARMATRIX_API_BASE` | for Matrix features | Matrix API origin (https, or http on localhost) |
| `RADARMATRIX_API_KEY` | for Matrix features | Matrix bearer key — never sent to a client |
| `OWNER_OPEN_ID` | for founder sign-in | Founder identity checked against the OAuth session |
| `MANUS_JWT_SECRET` | for founder sign-in | Session cookie signing secret |
| `MANUS_PROJECT_ID` | for founder sign-in | OAuth application id |
| `MANUS_OAUTH_API_URL` | for founder sign-in | OAuth server endpoint (alias: `OAUTH_SERVER_URL`) |
| `DATABASE_URL` | required for founder sign-in | MySQL connection string |
| `RECODE_EXECUTION_ROOTS` | for local projects | JSON map `projectId -> absolute path` for local projects |
| `GITHUB_TOKEN` | for the GitHub adapter | Server-side GitHub token |
| `CHROMIUM_BIN` | for the browser host | Chromium/Chrome executable (the Docker image sets `/usr/bin/chromium`) |
| `RECODE_BROWSER_PROFILES_DIR` | optional | Chromium profile dir (default `.data/browser-profiles`) |
| `RECODE_BROWSER_EXTENSIONS_DIR` | optional | MV3 extensions dir (default `.data/browser-extensions`) |
| `RECODE_BROWSER_START_TIMEOUT_MS` | optional | DevTools endpoint wait, default 60000, max 120000 |
| `RECODE_BROWSER_NO_SANDBOX` | optional | Set `false` to keep Chromium's sandbox |
| `RECODER_ALLOW_LOCAL_EXECUTION` | **never in production** | `true` enables the loopback-only dev principal; silently ignored when `NODE_ENV=production` |
| `PORT` | no | Listen port (default 3000; Render injects its own) |

Without Matrix configuration the workstation reports those capabilities as
`unavailable` and says why — it never simulates an agent reply, project or
successful operation.

## RADARMatrix integration

`server/workstation/matrix-client.ts` calls only routes that exist in
`stayAKTiV/RADARMatrix` `apps/matrix-api/server.mjs`:

- `GET /api/workspace/status`, `/projects`, `/tree/:id`, `/file/:id`, `/git/:id`
- `PUT /api/workspace/file/:id`
- `POST /api/workspace/terminal`, `/api/chat`, `/api/plan`
- `GET /api/agents`, `/api/connections`, `/api/extensions`

No endpoint is invented. When the Matrix API is not configured or does not
answer, the workstation reports the capability as `unavailable` and the agent
panel says so instead of simulating a reply.

## Browser host

`server/workstation/browser-host.ts` spawns a real Chromium process
(`headless_shell` or `chrome`/`chromium`) with a per-profile user-data
directory and a loopback-only DevTools port, then drives it over CDP:

- `GET  /api/workstation/browser/status` — binary, version, profile, tabs
- `GET  /api/workstation/browser/profiles`, `POST /browser/profiles`, `DELETE /browser/profiles/:profile`
- `GET  /api/workstation/browser/tabs`, `POST /browser/tabs` (open), `DELETE /browser/tabs/:tabId`
- `POST /api/workstation/browser/tabs/:tabId/navigate` — http/https/about:blank only
- `POST /api/workstation/browser/tabs/:tabId/history` — back/forward
- `GET  /api/workstation/browser/tabs/:tabId/screenshot` — PNG of the live tab
- `POST /api/workstation/browser/tabs/:tabId/evaluate` — run JS in the tab
- `GET  /api/workstation/browser/extensions` — installed MV3 extensions + loaded extension targets
- `POST /api/workstation/browser/extensions/validate` — validate an installed extension by name (confined to the extensions root)
- `DELETE /api/workstation/browser/extensions/:name` — remove an installed extension

The browser panel renders the host's screenshot of the active tab; it is not
an iframe. If no Chromium binary exists the panel says so and offers no fake
surface. The host shuts down after 10 minutes idle.

### MV3 extensions

A **full Chromium build** is required (the headless shell cannot load
extensions). The host prefers a full build (`CHROMIUM_BIN`, then
`/root/.cache/ms-playwright/chromium-*/chrome-linux/chrome`, then system
Chrome/Chromium) and falls back to the headless shell only when no full build
exists — in that case `extensions.supported` is `false` and the panel says so.

Unpacked MV3 extensions live in `RECODE_BROWSER_EXTENSIONS_DIR`
(default `.data/browser-extensions/<name>/`). Each is validated before load:
`manifest_version` must be 3, `name`/`version` present, and any declared
`background.service_worker` file must exist. Valid extensions are passed to
Chromium via `--load-extension` / `--disable-extensions-except`; the host then
reports the `chrome-extension://` targets (including service workers) actually
present over CDP in `extensions.loaded`. Extension storage and service workers
are Chromium's own, persisted in the profile's user-data directory.

Not claimed: Chrome Web Store installs, extension permission prompts, or
extension APIs beyond what Chromium itself provides in this build.

## Execution boundary

`server/workstation/execution-gateway.ts` is a real process runner, not a shell:

- parses the command line into argv and refuses shell metacharacters
- checks the binary against an allowlist
- confines the working directory to the registered project root
- scrubs the environment
- runs with `execFile` (no shell), a hard timeout and a 64 KB output cap
- returns `executed: true` only when a real child process ran

Missing binaries are reported as refused with the missing name, never
simulated.

## Honest capability status

| Capability | Status |
|---|---|
| Shared project context across editor/agent/terminal/git | implemented |
| Confined terminal execution | implemented (requires `RECODE_EXECUTION_ROOTS`) |
| RADARMatrix workspace + agent client | implemented (requires Matrix config) |
| Integration registry, approvals, audit | implemented |
| GitHub read adapter | implemented (requires `GITHUB_TOKEN`) |
| Chromium browser host process | implemented — real Chromium process driven over CDP (`server/workstation/browser-host.ts`); requires a Chromium binary (`CHROMIUM_BIN` or a standard install path) |
| Browser extensions (MV3) | implemented — unpacked MV3 extensions loaded via `--load-extension` in a full Chromium build; validated, listed and reported over CDP (`tests/browser-extensions.test.ts`) |
| Browser automation integration | implemented — `browser` adapter in the integration registry (tabs, open, navigate, screenshot, evaluate with approval, extensions list) |
| `radar.browser_automation` end-to-end | implemented — request recorded in RADARMatrix, approval decided there, execution through the Chromium host, outcome reported back (`server/workstation/browser-automation.ts`) |
| Desktop packaging (Electron/Tauri) | **not implemented** |

## radar.browser_automation — governed end to end

RADARMatrix is the authority for tool governance. The browser automation
contract is wired through it, not around it:

1. `POST /api/workstation/browser/automation/request` — reCODE asks
   RADARMatrix to record a `radar.browser_automation` request
   (`POST /api/tools/request` on the Matrix API). Matrix validates the action
   against the tool contract and returns an approval id with status `pending`.
   Nothing is executed at this point.
2. `POST /api/workstation/browser/automation/approvals/:id/approve|deny` —
   the decision is made in RADARMatrix
   (`POST /api/tools/approvals/:id/approve|deny`).
3. On approval, reCODE executes the action through the same `browser` adapter
   the workstation uses (real Chromium host over CDP) and reports the outcome
   back to RADARMatrix (`POST /api/tools/approvals/:id/complete`), closing the
   governance record. A denied request is never executed.
4. `GET /api/workstation/browser/automation/approvals` lists the governance
   records RADARMatrix holds.

The browser panel exposes the same flow: **Request screenshot** records a
`browser.screenshot` request for the active tab, and the pending item can be
approved or denied inline.

Matrix API routes added for this (in `apps/matrix-api/server.mjs`):

| Route | Purpose |
|---|---|
| `POST /api/tools/request` | Validate a tool request and record an approval |
| `GET /api/tools/approvals` | List approval records |
| `GET /api/tools/approvals/:id` | Read one record |
| `POST /api/tools/approvals/:id/approve` | Approve a pending request |
| `POST /api/tools/approvals/:id/deny` | Deny a pending request |
| `POST /api/tools/approvals/:id/complete` | Report the execution outcome |

Approval records are in-memory and bounded (500) in the Matrix API instance;
durable persistence is a deployment concern and is not simulated.

## Deploy to Render

The repository ships a production Dockerfile and a Render Blueprint
(`render.yaml`). The image:

- installs dependencies reproducibly (`pnpm install --frozen-lockfile`,
  `npm ci` for the workstation's own lockfile),
- builds the API server (`dist/index.js`) **and** the desktop workstation
  (`apps/workstation/dist/`), and fails the image build if either output is
  missing,
- installs full Chromium and sets `CHROMIUM_BIN=/usr/bin/chromium` so the
  browser host and MV3 extensions work,
- starts the production server on `0.0.0.0:$PORT` (Render injects `PORT`) and
  exposes `GET /api/health`,
- serves the workstation at `/workstation/` from the same origin as the API.

Deploy steps:

1. Push this repository to GitHub and connect it in the Render dashboard.
2. New → Blueprint → select the repo; Render reads `render.yaml`.
3. Render resolves `RADARMATRIX_API_BASE` and `RADARMATRIX_API_KEY` from the
   existing `radarmatrix-api` service. Supply the founder OAuth values and a
   valid MySQL `DATABASE_URL` in Render's secure environment-variable prompt.
   The database is required by the existing sign-in flow; PostgreSQL is not
   compatible with this project's MySQL driver. Never put secrets in Git.
4. Deploy. The health check hits `/api/health`.

Verify after deploy:

```bash
curl https://<service>.onrender.com/api/health          # {"ok":true,...}
curl -I https://<service>.onrender.com/workstation/     # 200, the app shell
```

The workstation APIs under `/api/workstation/*` require founder
authentication; unauthenticated requests receive `401 UNAUTHENTICATED`.
`RECODER_ALLOW_LOCAL_EXECUTION` is ignored when `NODE_ENV=production`.

## Persistence and hosting limitations

The container filesystem is **ephemeral**: everything under it is lost on a
redeploy or restart. Concretely:

- Browser profiles and installed MV3 extensions (default `.data/`) are lost.
  Attach a Render Disk and set `RECODE_BROWSER_PROFILES_DIR` and
  `RECODE_BROWSER_EXTENSIONS_DIR` to its path to keep them.
- Approval records and audit events are in-memory (bounded); they reset on
  restart. Durable storage is a deployment concern and is not simulated.
- Application sessions depend on `MANUS_JWT_SECRET` remaining stable; changing
  it invalidates existing sessions.
- The free Render plan spins the service down after inactivity; use a paid
  plan if the workstation must stay warm. No paid infrastructure is assumed by
  this repository.

## Tests

`tests/workstation-execution.test.ts`, `tests/workstation-integrations.test.ts`,
`tests/workstation-routes.test.ts`, `tests/workstation-cors.test.ts` cover the
execution boundary, approval gating, authentication, capability honesty and
the same-origin CORS allowance. `tests/browser-automation.test.ts` covers the
`radar.browser_automation` wiring against a stub Matrix API, including a real
Chromium screenshot executed only after approval.
