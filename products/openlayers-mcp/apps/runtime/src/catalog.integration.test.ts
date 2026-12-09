import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { RuntimeHandle } from './server.js'

let root:string, runtime:RuntimeHandle
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(),'openlayers-public-'))
  await writeFile(join(root,'index.html'),'<!doctype html>')
  await mkdir(join(root,'assets'))
  await writeFile(join(root,'assets','entry-fingerprint.js'),'export {}')
  vi.stubEnv('OPENLAYERS_HOST','127.0.0.1')
  vi.stubEnv('OPENLAYERS_SERVE_VIEWER','true')
  vi.stubEnv('OPENLAYERS_VIEWER_DIST',root)
  runtime = await (await import('./server.js')).startRuntime({port:0})
})
afterAll(async () => {
  try { await runtime?.close() } finally {
    vi.unstubAllEnvs()
    if (root) await rm(root,{recursive:true,force:true})
  }
})

it('serves an optional public catalog as mutable JSON, not the app shell or a fingerprinted asset', async () => {
  const url = runtime.origin + '/business-layers.json'
  const absent = await fetch(url)
  expect(absent.status).toBe(404)
  await absent.arrayBuffer()
  for (const name of ['before','after']) {
    await writeFile(join(root,'business-layers.json'), JSON.stringify([{id:'roads',name}]))
    const catalog = await fetch(url)
    expect(catalog.headers.get('cache-control')).toBe('no-store')
    expect(catalog.headers.get('content-type')).toContain('application/json')
    expect(await catalog.json()).toEqual([{id:'roads',name}])
  }
  const bundle = await fetch(runtime.origin+'/assets/entry-fingerprint.js',{method:'HEAD'})
  expect(bundle.headers.get('cache-control')).toContain('immutable')
})
