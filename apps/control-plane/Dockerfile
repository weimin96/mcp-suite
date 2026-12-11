FROM node:24-bookworm-slim AS build
WORKDIR /suite
COPY package*.json ./
COPY apps/control-plane/package.json ./apps/control-plane/
COPY packages/control-contracts/package.json ./packages/control-contracts/
RUN npm ci --workspace @mcp-suite/control-plane --include-workspace-root=false --no-audit --no-fund
COPY packages/control-contracts ./packages/control-contracts
COPY packages/share-contracts ./packages/share-contracts
COPY packages/sqlite-file-backup ./packages/sqlite-file-backup
COPY apps/control-plane ./apps/control-plane
RUN npm run build -w @mcp-suite/share-contracts && npm run build -w @mcp-suite/control-plane && npm prune --omit=dev --workspace @mcp-suite/control-plane --include-workspace-root=false
FROM node:24-bookworm-slim
WORKDIR /suite/apps/control-plane
COPY --from=build /suite/node_modules /suite/node_modules
COPY --from=build /suite/apps/control-plane/package.json ./
COPY --from=build /suite/apps/control-plane/dist ./dist
COPY --from=build /suite/apps/control-plane/public ./public
# COPY preserves source modes; source umask can yield 0600 assets that the
# non-root node user cannot read. a+rX adds read for all plus traverse for dirs.
RUN chmod -R a+rX ./public
COPY --from=build /suite/apps/control-plane/sql ./sql
RUN install -d -o node -g node -m 0700 /var/lib/mcp-control
VOLUME ["/var/lib/mcp-control"]
USER node
ENV MCP_CONTROL_SQLITE_PATH=/var/lib/mcp-control/control.sqlite
ENV MCP_CONTROL_HOST=0.0.0.0 MCP_CONTROL_PORT=9120
EXPOSE 9120
CMD ["node","dist/main.js"]
