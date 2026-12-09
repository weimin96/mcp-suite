import { defineConfig, loadEnv } from 'vite'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../../', import.meta.url))

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectRoot, '')
  const runtimeOrigin = env.OPENLAYERS_RUNTIME_ORIGIN
    ?? (mode === 'production' ? '' : 'http://127.0.0.1:9110')

  return {
    define: {
      __OPENLAYERS_RUNTIME_ORIGIN__: JSON.stringify(runtimeOrigin),
    },
    server: {
      host: env.OPENLAYERS_VIEWER_HOST ?? '127.0.0.1',
      port: Number(env.OPENLAYERS_VIEWER_PORT ?? 5180),
      strictPort: true,
      ...(runtimeOrigin ? {
        proxy: {
          '/api': {
            target: runtimeOrigin,
            changeOrigin: true,
          },
        },
      } : {}),
    },
  }
})

