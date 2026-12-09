import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { readdirSync } from 'node:fs'

import { defineConfig, type Plugin, type ViteDevServer } from 'vite'

const runtimePort = Number(process.env.CESIUM_WS_PORT ?? 9100)
const viewerPort = Number(process.env.CESIUM_VIEWER_PORT ?? 5174)
const runtimeOrigin = process.env.CESIUM_RUNTIME_ORIGIN ?? `http://localhost:${runtimePort}`
const runtimeSrc = fileURLToPath(new URL('./src', import.meta.url))
const viewerSources = readdirSync(runtimeSrc)
  .filter(name => /^viewer-(?:html|ui|style|shell|script-.+)\.ts$/.test(name))
  .map(name => resolve(runtimeSrc, name))

async function waitForRuntime(server: ViteDevServer): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await fetch(`${runtimeOrigin}/api/status`)
      return
    } catch {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
    }
  }
  server.config.logger.warn(`[viewer] Runtime is still unavailable at ${runtimeOrigin}`)
}

function runtimeViewerPlugin(): Plugin {
  let reloadTimer: NodeJS.Timeout | undefined

  return {
    name: 'cesium-mcp-runtime-viewer',
    configureServer(server) {
      server.watcher.add(viewerSources)
      server.watcher.on('change', file => {
        if (!viewerSources.includes(resolve(file))) return
        if (reloadTimer) clearTimeout(reloadTimer)
        reloadTimer = setTimeout(async () => {
          await waitForRuntime(server)
          server.ws.send({ type: 'full-reload' })
          server.config.logger.info('[viewer] Viewer source changed — browser reloaded')
        }, 150)
      })

      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET') return next()
        const requestUrl = new URL(req.url ?? '/', 'http://localhost')
        if (requestUrl.pathname !== '/' && requestUrl.pathname !== '/index.html') return next()

        try {
          const viewerModule = await server.ssrLoadModule('/src/viewer-html.ts') as {
            getViewerHtml: (token: string, requiresAuth: boolean, tiandituToken?: string) => string
          }
          let html = viewerModule.getViewerHtml(
            process.env.CESIUM_ION_TOKEN ?? '',
            Boolean(process.env.CESIUM_AUTH_TOKEN?.trim()),
            process.env.CESIUM_TIANDITU_TOKEN ?? '',
          )
          const runtimeConfig = `<script>window.__CESIUM_MCP_RUNTIME_ORIGIN__=${JSON.stringify(runtimeOrigin)}</script>`
          html = html.replace('<head>', `<head>${runtimeConfig}`)
          html = await server.transformIndexHtml(req.url ?? '/', html)

          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.end(html)
        } catch (error) {
          server.config.logger.error(`[viewer] Failed to load Runtime Viewer: ${error instanceof Error ? error.message : String(error)}`)
          res.statusCode = 502
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end('<!doctype html><meta charset="utf-8"><title>Viewer starting</title><body style="font-family:system-ui;padding:24px">Runtime 正在启动，请稍候刷新…</body>')
        }
      })
    },
  }
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [runtimeViewerPlugin()],
  server: {
    host: '127.0.0.1',
    port: viewerPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: runtimeOrigin,
        changeOrigin: true,
      },
      '/bridge.js': {
        target: runtimeOrigin,
        changeOrigin: true,
      },
      '/proxy': {
        target: runtimeOrigin,
        changeOrigin: true,
      },
    },
  },
})
