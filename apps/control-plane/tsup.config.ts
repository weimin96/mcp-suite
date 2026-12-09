import {defineConfig} from 'tsup';
export default defineConfig({entry:['src/main.ts','src/migrate.ts','src/export.ts'],format:['esm'],platform:'node',removeNodeProtocol:false,target:'node22',outDir:'dist',clean:true,noExternal:['@mcp-suite/control-contracts']});
