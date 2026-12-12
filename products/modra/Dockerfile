# Build from the mcp-suite root, not from products/modra.
FROM rust:1.98-bookworm AS kernel
WORKDIR /build
COPY products/modra/crates/modra-kernel ./crates/modra-kernel
RUN cargo build --locked --manifest-path crates/modra-kernel/Cargo.toml --release

FROM node:24-bookworm-slim AS workspace
WORKDIR /suite
COPY package.json package-lock.json ./
COPY products/modra ./products/modra
COPY packages/control-client ./packages/control-client
COPY packages/control-contracts ./packages/control-contracts
COPY packages/share-contracts ./packages/share-contracts

FROM workspace AS frontend
RUN npm ci --no-audit --no-fund --include=dev --workspace @modra/server --workspace @modra/web --include-workspace-root
RUN npm run build:share-contracts && npm run build:control-client && npm run build -w @modra/server && npm run build -w @modra/web

FROM workspace AS runtime-deps
RUN npm ci --no-audit --no-fund --omit=dev --workspace @modra/server \
    && mkdir -p products/modra/apps/server/node_modules

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3211
WORKDIR /app
COPY --from=runtime-deps /suite/node_modules ./node_modules
COPY --from=runtime-deps /suite/products/modra/apps/server/node_modules ./apps/server/node_modules
COPY --from=frontend /suite/products/modra/apps/server/package.json ./apps/server/package.json
COPY --from=frontend /suite/products/modra/apps/server/dist ./apps/server/dist
COPY --from=frontend /suite/products/modra/apps/web/dist ./apps/web/dist
COPY --from=kernel /build/crates/modra-kernel/target/release/modra-kernel ./crates/modra-kernel/target/release/modra-kernel
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
WORKDIR /app/apps/server
EXPOSE 3211
CMD ["node","dist/index.js"]

FROM runtime AS native
USER root
RUN install -d -o node -g node -m 0700 /data
ENV MODRA_NATIVE_PLUGIN=1
USER node

FROM runtime AS standard
VOLUME ["/app/data"]
