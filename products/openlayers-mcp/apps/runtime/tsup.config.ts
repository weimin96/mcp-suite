import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/cli.ts', 'src/stdio.ts'],
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  splitting: false,
  sourcemap: true,
  clean: true,
  dts: false,
  noExternal: [/^@openlayers-mcp\//],
})
