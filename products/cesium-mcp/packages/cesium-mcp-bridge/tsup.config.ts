import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { 'cesium-mcp-bridge.browser': 'src/index.ts' },
  format: ['iife'],
  globalName: 'CesiumMcpBridge',
  splitting: false,
  clean: true,
  treeshake: true,
  esbuildPlugins: [{
    name: 'cesium-global',
    setup(build) {
      build.onResolve({ filter: /^cesium$/ }, () => ({
        path: 'cesium',
        namespace: 'cesium-global',
      }))
      build.onLoad({ filter: /.*/, namespace: 'cesium-global' }, () => ({
        contents: 'module.exports = globalThis.Cesium',
        loader: 'js',
      }))
    },
  }],
})
