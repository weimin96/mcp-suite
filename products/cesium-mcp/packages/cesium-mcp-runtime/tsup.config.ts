import { defineConfig } from 'tsup'
import pkg from './package.json'

export default defineConfig({
  entry: ['src/cli.ts'],
  format: ['esm'],
  dts: false,
  splitting: false,
  clean: true,
  target: 'node20',
  external: ['undici'],
  noExternal:['@mcp-suite/control-contracts'],
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
})
