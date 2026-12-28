# reCODE Desktop Workstation

**Status:** implemented and verified in this repository. Not deployed.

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

| Variable | Where | Purpose |
|---|---|---|
| `RADARMATRIX_API_BASE` | server | Matrix API origin (https, or localhost) |
| `RADARMATRIX_API_KEY` | server | Matrix bearer key — never sent to a client |
| `RECODE_EXECUTION_ROOTS` | server | JSON map `projectId -> absolute path` for local projects |
| `RECODER_ALLOW_LOCAL_EXECUTION` | server | `true` enables the loopback-only dev principal (never in production) |
| `OWNER_OPEN_ID` | server | Founder identity for the authenticated principal |
| `GITHUB_TOKEN` | server | Server-side GitHub token for the GitHub adapter |

No secret is ever placed in frontend code, browser storage or a public
environment variable.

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
| Chromium browser host process | **not implemented** — the browser panel is an embedded webview |
| Browser extensions (MV3) | **not implemented** — not claimed |
| Desktop packaging (Electron/Tauri) | **not implemented** |

## Tests

`tests/workstation-execution.test.ts`, `tests/workstation-integrations.test.ts`,
`tests/workstation-routes.test.ts`, `tests/workstation-cors.test.ts` cover the
execution boundary, approval gating, authentication, capability honesty and
the same-origin CORS allowance.
