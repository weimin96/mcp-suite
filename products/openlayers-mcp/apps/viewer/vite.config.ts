import { defineConfig, loadEnv, type Plugin } from 'vite'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../../', import.meta.url))

/** Keep `/share` (the production Runtime route) working in the Vite dev server. */
function shareRoutePlugin(): Plugin {
  return {
    name: 'openlayers-share-route',
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url === '/share' || request.url === '/share/') {
          request.url = '/share.html'
        }
        next()
      })
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectRoot, '')
  const runtimeOrigin = env.OPENLAYERS_RUNTIME_ORIGIN
    ?? (mode === 'production' ? '' : 'http://127.0.0.1:9110')

  return {
    define: {
      __OPENLAYERS_RUNTIME_ORIGIN__: JSON.stringify(runtimeOrigin),
    },
    plugins: [shareRoutePlugin()],
    build: {
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          share: fileURLToPath(new URL('./share.html', import.meta.url)),
        },
      },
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
