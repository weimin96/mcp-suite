import {defineConfig} from 'tsup';

export default defineConfig({
  entry:{
    'plugin-ingress':'src/plugin-ingress.ts',
    'plugin-trace-worker':'src/plugin-trace-worker.ts',
    main:'src/main.ts',migrate:'src/migrate.ts',export:'src/export.ts',snapshot:'src/snapshot.ts',
    'plugin-data-backup':'src/plugin-data-backup-cli.ts','plugin-runner':'src/plugin-runner.ts',
  },
  format:['esm'],platform:'node',removeNodeProtocol:false,target:'node22',outDir:'dist',clean:true,
  noExternal:['@mcp-suite/control-contracts','@mcp-suite/share-contracts'],
});
