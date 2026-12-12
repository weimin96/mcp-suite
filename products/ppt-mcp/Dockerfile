FROM node:24-bookworm-slim AS build
WORKDIR /suite
COPY package.json package-lock.json ./
COPY products/ppt-mcp ./products/ppt-mcp
RUN npm ci --workspace @mcp-suite/ppt-mcp --include-workspace-root=false --no-audit --no-fund \
  && npm run build --workspace @mcp-suite/ppt-mcp

FROM node:24-bookworm-slim AS runtime
WORKDIR /suite
ENV NODE_ENV=production PPT_MCP_HOST=0.0.0.0 PPT_MCP_PORT=9120
COPY package.json package-lock.json ./
COPY --from=build /suite/products/ppt-mcp/package.json ./products/ppt-mcp/
COPY --from=build /suite/products/ppt-mcp/dist ./products/ppt-mcp/dist
RUN npm ci --omit=dev --workspace @mcp-suite/ppt-mcp --include-workspace-root=false --no-audit --no-fund \
  && npm cache clean --force
RUN install -d -o node -g node -m 0700 /data
ENV PPT_MCP_ARTIFACT_DIR=/data
VOLUME ["/data"]
USER node
EXPOSE 9120
CMD ["node", "products/ppt-mcp/dist/cli.js"]
