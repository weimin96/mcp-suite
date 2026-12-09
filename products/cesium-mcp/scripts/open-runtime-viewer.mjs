import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const port = process.env.CESIUM_WS_PORT ?? '9100'
const viewerPort = process.env.CESIUM_VIEWER_PORT ?? port
const sessionId = process.env.DEFAULT_SESSION_ID ?? 'default'
const baseUrl = `http://localhost:${port}`
const viewerBaseUrl = `http://localhost:${viewerPort}`
const viewerUrl = `${viewerBaseUrl}/?session=${encodeURIComponent(sessionId)}`

for (let attempt = 0; attempt < 50; attempt++) {
  try {
    const response = await fetch(`${baseUrl}/api/status`)
    if (response.ok) {
      const viewerResponse = await fetch(viewerBaseUrl)
      if (viewerResponse.ok) {
        if (process.env.CESIUM_NO_OPEN === '1') {
          console.log('[cesium-mcp] Viewer ready: ' + viewerUrl)
        } else {
          openBrowser(viewerUrl)
        }
        process.exit(0)
      }
    }
  } catch {
    // Runtime or Vite Viewer is still starting.
  }
  await delay(100)
}

throw new Error(`Cesium runtime/viewer did not become ready at ${baseUrl} / ${viewerBaseUrl}`)

function openBrowser(url) {
  if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
}
