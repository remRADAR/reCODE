# Freebuff upstream pin for reCODE

Reviewed upstream: [CodebuffAI/freebuff](https://github.com/CodebuffAI/freebuff)

Pinned commit: `1ed6c29849026b25a06fd1a590f52001595b74de`

Reviewed on: 2026-12-29

## What this pin means

This is a reproducible source reference, not a claim that the Freebuff runtime has already been integrated. The public repository is a Bun monorepo. The `@codebuff/agent-runtime` package is a private workspace package, not a standalone published Node dependency. Its package metadata declares AI SDK 7, `zod-from-json-schema`, and Lodash; runtime imports also resolve across the monorepo.

The public SDK is not interchangeable with the hosted Freebuff experience and requires a Codebuff API key. reCODE must not depend on that key merely to start its workstation.

## Required integration contract

1. Vendor only the minimum runtime modules needed for the selected agent loop, with the upstream commit pinned and Apache-2.0 `LICENSE` and `NOTICE` attribution retained.
2. Resolve and pin every transitive workspace dependency. Do not pull a floating `main` branch at build time.
3. Expose the runtime through a reCODE-owned adapter interface with deterministic inputs, cancellation, structured events, and bounded execution.
4. Route model selection and authoritative reasoning through RADARMatrix.
5. Route every tool call through reCODE's approval registry, filesystem root jail, process policy, and audit trail.
6. Keep remote executable agent registries disabled. Load only reviewed, local, version-controlled agent definitions.
7. Add tests for approval denial, path traversal, tool allowlisting, cancellation, timeout, and audit recording before enabling execution.

## Current status

The source pin and integration constraints are documented. Runtime source has not yet been vendored or wired into the application. This remains a required implementation phase; the preview deployment is not evidence of Freebuff runtime integration.
