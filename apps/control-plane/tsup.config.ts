import {defineConfig} from 'tsup';
export default defineConfig({entry:['src/main.ts','src/migrate.ts','src/export.ts','src/snapshot.ts','src/plugin-data-backup.ts','src/plugin-runner.ts'],format:['esm'],platform:'node',removeNodeProtocol:false,target:'node22',outDir:'dist',clean:true,noExternal:['@mcp-suite/control-contracts','@mcp-suite/share-contracts']});
