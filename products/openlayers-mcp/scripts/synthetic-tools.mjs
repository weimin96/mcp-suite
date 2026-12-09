import {readFile} from 'node:fs/promises'

const directory = new URL('../test-fixtures/synthetic-scenario/', import.meta.url)
const json = async url => JSON.parse(await readFile(url, 'utf8'))
let nextId = 0

export async function readSyntheticScenario() {
  const manifest = await json(new URL('manifest.json', directory))
  if (manifest.synthetic !== true || manifest.schemaVersion !== 1) throw Error('不支持的合成场景')
  const layers = new Map()
  for (const {id, file} of manifest.layers) {
    if (layers.has(id) || !/^[a-z0-9-]+\.geojson$/.test(file)) throw Error('无效的合成图层：' + id)
    layers.set(id, await json(new URL(file, directory)))
  }
  return {manifest, layers}
}

// Call only a literal loopback Runtime. Domain failures stay in the MCP result
// so the regression can test a rejected edit separately from transport errors.
export async function callSyntheticTool(origin, name, args = {}, session = 'synthetic') {
  const base = new URL(origin)
  if (base.origin !== origin || base.protocol !== 'http:' || base.hostname !== '127.0.0.1')
    throw Error('合成场景仅允许本机回环 Runtime')
  const endpoint = new URL('/mcp', origin)
  endpoint.searchParams.set('sessionId', session)
  const id = ++nextId
  const res = await fetch(endpoint, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(16_000),
    headers:{accept:'application/json, text/event-stream', 'content-type':'application/json', 'mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name, arguments:args}}),
  })
  if (!res.ok) throw Error(name + ': HTTP ' + res.status)
  const raw = await res.text()
  const reply = JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1] ?? raw)
  if (reply.id !== id || reply.error || !reply.result) throw Error(name + ': ' + (reply.error?.message ?? '无有效 MCP 回复'))
  return reply.result
}
