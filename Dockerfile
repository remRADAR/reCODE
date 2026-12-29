# syntax=docker/dockerfile:1

ARG NODE_VERSION=22.21.1
FROM node:${NODE_VERSION}-bookworm-slim AS base

WORKDIR /app
ENV NODE_ENV=production

ARG PNPM_VERSION=9.12.0
RUN npm install --global pnpm@${PNPM_VERSION}

# Build the API and the separate React/Vite workstation.
FROM base AS build
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp pkg-config python-is-python3 && \
    rm -rf /var/lib/apt/lists/*

COPY .npmrc package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false

COPY . .
RUN pnpm run build:editor && pnpm run build
RUN npm ci --prefix apps/workstation --no-audit --no-fund && \
    npm run build --prefix apps/workstation

# Keep runtime dependencies only after all build artifacts exist.
RUN pnpm prune --prod

FROM base AS runtime
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y chromium ca-certificates fonts-liberation && \
    rm -rf /var/lib/apt/lists/*

ENV CHROMIUM_BIN=/usr/bin/chromium \
    HOME=/home/node

COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/.data && chown -R node:node /app/.data

USER node
EXPOSE 10000
CMD ["node", "dist/index.js"]
