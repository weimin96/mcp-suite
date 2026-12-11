import {defineConfig} from 'tsup';

export default defineConfig({
  entry:['src/index.ts','src/service-worker.ts'],format:['esm'],platform:'node',target:'node22',outDir:'dist',
  noExternal:['@modra/shared','@modra/cad-features','@mcp-suite/control-contracts','@mcp-suite/control-client','@mcp-suite/share-contracts'],clean:true
});
