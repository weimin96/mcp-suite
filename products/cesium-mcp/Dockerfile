FROM node:22-bookworm-slim AS builder

WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/cesium-mcp-contracts/package.json ./packages/cesium-mcp-contracts/package.json
COPY packages/cesium-mcp-bridge/package.json ./packages/cesium-mcp-bridge/package.json
COPY packages/cesium-mcp-runtime/package.json ./packages/cesium-mcp-runtime/package.json

RUN npm ci

COPY packages ./packages
COPY scripts ./scripts

RUN npm run build -w packages/cesium-mcp-contracts \
    && npm run build -w packages/cesium-mcp-bridge \
    && npm run build -w packages/cesium-mcp-runtime \
    && npm prune --omit=dev

FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

RUN mkdir -p /var/lib/cesium-mcp \
    && chown node:node /var/lib/cesium-mcp

COPY --from=builder /src/node_modules ./node_modules
COPY --from=builder /src/packages/cesium-mcp-contracts ./packages/cesium-mcp-contracts
COPY --from=builder /src/packages/cesium-mcp-runtime ./packages/cesium-mcp-runtime

USER node
ENTRYPOINT ["node", "/app/packages/cesium-mcp-runtime/dist/cli.js"]
CMD ["--transport", "http", "--port", "9200"]
