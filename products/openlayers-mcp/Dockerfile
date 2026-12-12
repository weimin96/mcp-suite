# Build context: mcp-suite root (docker build -f products/openlayers-mcp/Dockerfile .)
FROM node:24-bookworm-slim AS build
WORKDIR /suite
COPY package.json package-lock.json ./
COPY packages ./packages
COPY products/openlayers-mcp ./products/openlayers-mcp
RUN npm ci --no-audit --no-fund && npm run build:openlayers
FROM node:24-bookworm-slim AS runtime
WORKDIR /suite
ENV NODE_ENV=production OPENLAYERS_HOST=0.0.0.0 OPENLAYERS_RUNTIME_PORT=9110
COPY package.json package-lock.json ./
COPY --from=build /suite/packages/control-contracts ./packages/control-contracts
COPY --from=build /suite/packages/control-client/package.json ./packages/control-client/
COPY --from=build /suite/packages/control-client/dist ./packages/control-client/dist
COPY --from=build /suite/packages/map-connection/package.json ./packages/map-connection/
COPY --from=build /suite/packages/map-connection/dist ./packages/map-connection/dist
COPY --from=build /suite/packages/viewer-ui/package.json ./packages/viewer-ui/
COPY --from=build /suite/packages/viewer-ui/dist ./packages/viewer-ui/dist
COPY --from=build /suite/packages/share-contracts/package.json ./packages/share-contracts/
COPY --from=build /suite/packages/share-contracts/dist ./packages/share-contracts/dist
RUN chmod -R a+rX /suite/packages/viewer-ui
COPY --from=build /suite/products/openlayers-mcp/packages/map-contracts/package.json ./products/openlayers-mcp/packages/map-contracts/
COPY --from=build /suite/products/openlayers-mcp/packages/map-core/package.json ./products/openlayers-mcp/packages/map-core/
COPY --from=build /suite/products/openlayers-mcp/apps/runtime/package.json ./products/openlayers-mcp/apps/runtime/
COPY --from=build /suite/products/openlayers-mcp/apps/runtime/dist ./products/openlayers-mcp/apps/runtime/dist
COPY --from=build /suite/products/openlayers-mcp/apps/viewer/dist ./products/openlayers-mcp/apps/viewer/dist
COPY scripts/openlayers-snapshot.mjs ./scripts/openlayers-snapshot.mjs
COPY packages/sqlite-file-backup/snapshot.ts ./packages/sqlite-file-backup/snapshot.ts
RUN npm ci --omit=dev -w @openlayers-mcp/runtime --include-workspace-root=false --no-audit --no-fund && npm cache clean --force
USER node
EXPOSE 9110
CMD ["node","products/openlayers-mcp/apps/runtime/dist/cli.js"]

# Native platform runtime: same business code, isolated identity and data volume.
FROM runtime AS native
USER root
RUN install -d -o node -g node -m 0700 /data
ENV OPENLAYERS_NATIVE_PLUGIN=1
USER node

# Default build remains compatible with existing independently deployed products.
FROM runtime AS standard
