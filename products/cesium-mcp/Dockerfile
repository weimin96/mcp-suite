# Build context: mcp-suite root (docker build -f products/cesium-mcp/Dockerfile .)
FROM node:24-bookworm-slim AS build
WORKDIR /suite
COPY package.json package-lock.json ./
COPY packages ./packages
COPY products/cesium-mcp ./products/cesium-mcp
RUN npm ci --no-audit --no-fund && npm run build:cesium
# Install only the Runtime's dependency closure, including nested workspace modules.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /suite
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
COPY --from=build /suite/products/cesium-mcp/packages/cesium-mcp-contracts/package.json ./products/cesium-mcp/packages/cesium-mcp-contracts/
COPY --from=build /suite/products/cesium-mcp/packages/cesium-mcp-contracts/dist ./products/cesium-mcp/packages/cesium-mcp-contracts/dist
COPY --from=build /suite/products/cesium-mcp/packages/cesium-mcp-runtime/package.json ./products/cesium-mcp/packages/cesium-mcp-runtime/
COPY --from=build /suite/products/cesium-mcp/packages/cesium-mcp-runtime/dist ./products/cesium-mcp/packages/cesium-mcp-runtime/dist
RUN npm ci --omit=dev -w cesium-mcp-runtime --include-workspace-root=false --no-audit --no-fund && npm cache clean --force \
    && mkdir -p /var/lib/cesium-mcp && chown node:node /var/lib/cesium-mcp
USER node
ENTRYPOINT ["node","products/cesium-mcp/packages/cesium-mcp-runtime/dist/cli.js"]
CMD ["--transport","http","--port","9200"]
