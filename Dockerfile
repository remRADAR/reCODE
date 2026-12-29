# syntax=docker/dockerfile:1
#
# reCODE production image (Render-compatible).
#
# One image runs both halves of the app under a single origin:
#   - the API server (esbuild bundle in dist/, started with `node dist/index.js`)
#   - the desktop workstation (Vite build in apps/workstation/dist/, served at /workstation/)
#
# Full Chromium (not headless_shell) is installed so the browser host works and
# MV3 extensions can load. The server listens on 0.0.0.0:$PORT — Render injects
# PORT — and exposes GET /api/health for the health check.
#
# Required runtime configuration is documented in docs/WORKSTATION.md and
# render.yaml. Never bake secrets into the image.

FROM node:22-bookworm-slim AS base

ENV NODE_ENV=production
WORKDIR /app

RUN npm install -g pnpm@9.12.0 --ignore-scripts

# ---------------------------------------------------------------------------
# Build stage: install, build the server AND the workstation, prune dev deps.
# ---------------------------------------------------------------------------
FROM base AS build

# Toolchain for any native dependency that has no prebuilt binary.
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential pkg-config python3 && \
    rm -rf /var/lib/apt/lists/*

# Root server dependencies, reproducible from the committed lockfile.
# Lifecycle scripts stay disabled: esbuild/unrs-resolver ship their native
# binaries as optional dependencies, so no postinstall is required.
COPY .npmrc package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

# Application source (the workstation build aliases ../../packages/contracts).
COPY . .

# Build the API server bundle -> dist/index.js
RUN pnpm build

# Build the desktop workstation (standalone npm project, own lockfile)
# -> apps/workstation/dist/ (fully static output).
RUN cd apps/workstation && npm ci --ignore-scripts && npm run build

# The workstation output is static; its build-time node_modules is not needed
# at runtime and would bloat the image.
RUN rm -rf apps/workstation/node_modules

# Drop root devDependencies; only production dependencies remain.
RUN pnpm prune --prod

# Fail the image build unless both outputs exist.
RUN test -f /app/dist/index.js && test -f /app/apps/workstation/dist/index.html

# ---------------------------------------------------------------------------
# Runtime stage
# ---------------------------------------------------------------------------
FROM base AS runtime

# Full Chromium build (Debian package) so the browser host can load MV3
# extensions. Installed system-wide; CHROMIUM_BIN points at the executable.
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y chromium && \
    rm -rf /var/lib/apt/lists/*

ENV CHROMIUM_BIN=/usr/bin/chromium \
    PORT=3000

COPY --from=build /app /app

# The server writes browser profiles and extensions under .data/ in its
# working directory; make that writable by the non-root runtime user.
RUN mkdir -p /app/.data && chown -R node:node /app/.data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
