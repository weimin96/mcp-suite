FROM rust:1.98-bookworm AS kernel
WORKDIR /build
COPY crates/modra-kernel ./crates/modra-kernel
RUN cargo build --manifest-path crates/modra-kernel/Cargo.toml --release

FROM node:24-bookworm-slim AS frontend
WORKDIR /build
COPY package.json package-lock.json ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN npm ci --no-audit --no-fund
COPY apps ./apps
COPY packages ./packages
RUN npm run build -w @modra/server && npm run build -w @modra/web

FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3211
WORKDIR /app
COPY --from=frontend /build/node_modules ./node_modules
COPY --from=frontend /build/apps/server/dist ./apps/server/dist
COPY --from=frontend /build/apps/web/dist ./apps/web/dist
COPY --from=kernel /build/crates/modra-kernel/target/release/modra-kernel ./crates/modra-kernel/target/release/modra-kernel
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
WORKDIR /app/apps/server
EXPOSE 3211
VOLUME ["/app/data"]
CMD ["node","dist/index.js"]
