# syntax=docker/dockerfile:1
# Build tools are installed only in this stage. NODE_ENV=production is set
# exclusively in the runtime stage so npm/pnpm cannot omit compiler tooling.
FROM node:22.21.1-bookworm-slim AS base
WORKDIR /app
RUN npm install --global pnpm@9.12.0

FROM base AS build
ENV NODE_ENV=development
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential pkg-config python3 && \
    rm -rf /var/lib/apt/lists/*
COPY .npmrc package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false
COPY . .
RUN pnpm run build:editor && pnpm run build
# Workstation is a separate npm project; explicitly include tsc/Vite dev tools.
RUN npm ci --prefix apps/workstation --include=dev --no-audit --no-fund && \
    npm run build --prefix apps/workstation
RUN rm -rf apps/workstation/node_modules
RUN pnpm prune --prod
RUN test -s /app/dist/index.js && test -s /app/apps/workstation/dist/index.html

FROM node:22.21.1-bookworm-slim AS runtime
ENV NODE_ENV=production \
    CHROMIUM_BIN=/usr/bin/chromium \
    PORT=10000 \
    RECODE_BROWSER_PROFILES_DIR=/tmp/recode/browser-profiles \
    RECODE_BROWSER_EXTENSIONS_DIR=/tmp/recode/browser-extensions
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y chromium ca-certificates fonts-liberation && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /tmp/recode/browser-profiles /tmp/recode/browser-extensions && \
    chown -R node:node /tmp/recode
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||10000)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
