import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wfsBusinessSourceSchema } from '@openlayers-mcp/contracts'
import { buildWfsGetFeatureUrl, loadWfsViewport, WFS_CRS84, WFS_LIMITS } from './remote-vector-transport.js'

const bbox = [110, 20, 120, 30] as const
const source = (url: string) => ({ url, typeName: 'demo:roads' })
const options = () => ({ signal: new AbortController().signal })
const row = (id: unknown) => ({ type: 'Feature', id, geometry: { type: 'Point', coordinates: [113, 22] }, properties: { '名称': '道路' } })
const page = (rows: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'FeatureCollection', features: rows, ...extra })
const json = (res: Parameters<RequestListener>[1], data: unknown) => {
  res.setHeader('content-type', 'application/geo+json; charset=utf-8'); res.end(JSON.stringify(data))
}
async function withServer(handler: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error('Expected a loopback port')
    await run('http://127.0.0.1:' + a.port + '/wfs')
  } finally {
    const closed = once(server, 'close')
    server.close(); server.closeAllConnections()
    await closed
  }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('fixed, bounded WFS2 viewport transport', () => {
  it('only builds a fixed GetFeature request using longitude-first CRS84 in both output and bbox', () => {
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:5180' })
    const url = buildWfsGetFeatureUrl(source('/ows'), bbox, 0, 123)
    expect(url.origin + url.pathname).toBe('http://127.0.0.1:5180/ows')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      service:'WFS', version:'2.0.0', request:'GetFeature', typeNames:'demo:roads',
      outputFormat:'application/json', srsName:WFS_CRS84, bbox:'110,20,120,30,' + WFS_CRS84, count:'123', startIndex:'0',
    })
    expect(() => buildWfsGetFeatureUrl(source('/ows'), [170, -10, -170, 10], 0, 1)).toThrow(/ordered/)
    expect(() => buildWfsGetFeatureUrl(source('/ows'), [110, 80, 112, 91], 0, 1)).toThrow(/WGS84/)
    expect(() => buildWfsGetFeatureUrl(source('/ows'), bbox, 0, WFS_LIMITS.pageSize + 1)).toThrow(/window/)
  })
  it('rejects endpoints with credentials, query, fragment, or non-fixed hosts, and rejects arbitrary query parameters', () => {
    const good = { kind:'wfs', id:'roads', name:'Roads', ...source('/ows') }
    expect(wfsBusinessSourceSchema.safeParse(good).success).toBe(true)
    for (const url of ['//other.invalid/wfs','https://user:pw@host.invalid/wfs','/wfs?token=opaque',
      '/wfs#section','file:///tmp/wfs','https:///other.invalid/x','/{host}/wfs','/a\\z','https://@host.invalid/ows'])
      expect(wfsBusinessSourceSchema.safeParse({ ...good, url }).success).toBe(false)
    for (const typeName of ['a:b,c:d','a:b&count=500','bad:type:extra'])
      expect(wfsBusinessSourceSchema.safeParse({ ...good, typeName }).success).toBe(false)
    expect(wfsBusinessSourceSchema.safeParse({ ...good, headers: {} }).success).toBe(false)
  })
  it('only the explicitly configured GeoServer profile accepts its observed top-level CRS84 response label; never swaps or admits other CRSs', async () => {
    const crs = (name:string) => ({type:'name',properties:{name}})
    const legacy = crs('urn:ogc:def:crs:EPSG::4326')
    let payload:unknown = page([row('sites.1')],{numberMatched:1,crs:legacy})
    await withServer((req,res) => {
      expect(new URL(req.url!,'http://127.0.0.1').searchParams.get('srsName')).toBe(WFS_CRS84)
      json(res,payload)
    }, async url => {
      const configured = { ...source(url), profile:'geoserver' as const }
      const read = () => loadWfsViewport(configured,bbox,options())
      expect(wfsBusinessSourceSchema.safeParse({kind:'wfs',id:'sites',name:'QA',...configured}).success).toBe(true)
      expect(wfsBusinessSourceSchema.safeParse({kind:'wfs',id:'sites',name:'QA',...configured,profile:'guess'}).success).toBe(false)
      await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow(/longitude-first/)
      expect((await read()).data.features[0]).toMatchObject({id:'sites.1',geometry:{coordinates:[113,22]}})
      for (const invalid of [
        page([row(1)],{crs:crs('EPSG:4326')}),
        page([row(1)],{crs:crs('urn:ogc:def:crs:EPSG::3857')}),
        page([{...row(1),crs:legacy}],{crs:legacy}),
        page([{...row(1),geometry:{type:'Point',coordinates:[22,113]}}],{crs:legacy}),
      ]) { payload=invalid;await expect(read()).rejects.toThrow() }
    })
  })
  it('reads stable typed IDs over a real short-page service; never follows supplied continuations or sends credentials', async () => {
    const calls: URL[] = []
    const ids = [7, '7', 'constructor']
    const spy = vi.spyOn(globalThis, 'fetch')
    await withServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1')
      calls.push(url)
      const index = Number(url.searchParams.get('startIndex'))
      json(res, page(ids.slice(index, index + 1).map(row), { numberMatched: 'unknown', next: '/should-not-follow' }))
    }, async url => {
      const result = await loadWfsViewport(source(url), bbox, options())
      expect(result).toMatchObject({ status:'complete', pages:4 })
      expect(result.data.features.map(r => r.id)).toEqual(ids)
      expect(result.data.features[0]?.properties).toEqual({ '名称':'道路' })
      expect(calls.map(u=>[u.pathname, u.searchParams.get('startIndex')])).toEqual([0,1,2,3].map(i=>['/wfs',String(i)]))
      expect(spy.mock.calls.every(([,init]) => init?.credentials === 'omit' && init.redirect === 'error' && init.referrerPolicy === 'no-referrer')).toBe(true)
    })
  })
  it('reports known complete even if exactly at cap, without issuing another request', async () => {
    await withServer((_req,res) => json(res,page([row(1)],{numberReturned:1,numberMatched:1})), async url => {
      const result = await loadWfsViewport(source(url),bbox,{...options(),limits:{maxFeatures:1,maxPages:1}})
      expect(result).toMatchObject({status:'complete',pages:1})
    })
  })
  it('distinguishes feature, page, and accumulated byte limits, keeping only previously validated entire pages', async () => {
    const counts: number[] = []
    await withServer((req,res) => {
      const q = new URL(req.url!, 'http://127.0.0.1').searchParams
      const id = Number(q.get('startIndex')); counts.push(Number(q.get('count')))
      json(res, page([row(id)], {numberMatched:99}))
    }, async url => {
      const load = (limits: {maxFeatures?:number;maxPages?:number;maxBytes?:number}) => loadWfsViewport(source(url),bbox,{...options(),limits})
      expect(await load({ maxFeatures:2 })).toMatchObject({ status:'partial', reason:'feature-limit',pages:2 })
      expect(counts).toEqual([2,1]); counts.length=0
      expect(await load({maxPages:1})).toMatchObject({status:'partial',reason:'page-limit',pages:1})
      const one = Buffer.byteLength(JSON.stringify(page([row(0)], {numberMatched:99})))
      expect(await load({maxBytes:one+10})).toMatchObject({status:'partial',reason:'byte-limit',data:{features:[row(0)]}})
    })
  })
  it('bounds chunked bodies with no size header and never parses a truncated first page', async () => {
    await withServer((_req,res)=>{
      res.writeHead(200,{'Content-Type':'application/json','Transfer-Encoding':'chunked'})
      res.write(' '.repeat(1024)); res.end(' '.repeat(1024))
    }, async url => {
      await expect(loadWfsViewport(source(url),bbox,{...options(), limits:{maxBytes:500}})).rejects.toThrow(/byte limit/)
    })
  })
  it('enforces decoded bytes even on a small compressed HTTP entity', async () => {
    const compressed = gzipSync(JSON.stringify(page([row(1)],{ padding:'A'.repeat(8_000) })))
    expect(compressed.byteLength).toBeLessThan(512)
    await withServer((_req,res)=>{
      res.writeHead(200,{'Content-Type':'application/json','Content-Encoding':'gzip','Content-Length':compressed.byteLength})
      res.end(compressed)
    },async url=>{
      await expect(loadWfsViewport(source(url),bbox,{...options(),limits:{maxBytes:512}})).rejects.toThrow(/byte limit/)
    })
  })
  it('rejects unstable paging, malformed features, unsupported CRS and inconsistent service metadata', async () => {
    let data: unknown
    await withServer((_req,res)=>json(res,data),async url=>{
      const failures: [unknown,RegExp][] = [
        [page([row(undefined)]),/stable/], [page([row(Number.MAX_SAFE_INTEGER + 1)]),/stable/],
        [page([{...row(1),geometry:null}]),/geometry/], [page([row('same'),row('same')]),/Duplicate/],
        [page([{...row(1),geometry:{type:'Point',coordinates:[181,90]}}]),/GeoJSON/],
        [page([row(1)],{crs:{type:'name',properties:{name:'EPSG:4326'}}}),/longitude-first/],
        [page([row(1)],{numberReturned:2}),/numberReturned/], [page([row(1)],{numberMatched:0}),/numberMatched/],
        [page([],{numberMatched:'not a count'}),/result count/], [page([],{numberMatched:1}),/numberMatched/],
      ]
      for(const [input,error] of failures){ data=input; await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow(error) }
      data=page([row(1)],{numberMatched:3})
      await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow(/Duplicate/)
      data=page([row(1),row(2)],{numberMatched:2})
      await expect(loadWfsViewport(source(url),bbox,{...options(),limits:{pageSize:1}})).rejects.toThrow(/page size/)
    })
  })
  it('rejects errors without including service response bodies, and never follows redirects', async () => {
    let mode = 'redirect', requests = 0
    await withServer((_req,res)=>{
      requests++
      if(mode==='redirect'){res.writeHead(302,{Location:'/other'});res.end()}
      else if(mode==='status'){res.statusCode=503;res.end('private upstream detail')}
      else {res.setHeader('Content-Type','text/xml');res.end('<Exception>private upstream detail</Exception>')}
    },async url=>{
      await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow(/redirect/)
      expect(requests).toBe(1)
      mode='status';await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow('WFS returned HTTP 503')
      mode='xml';await expect(loadWfsViewport(source(url),bbox,options())).rejects.toThrow('WFS did not return GeoJSON')
    })
  })
  it('cancels a superseded viewport that is waiting on its streamed body', async () => {
    let started!: () => void
    const received = new Promise<void>(resolve => {started=resolve})
    await withServer((_req,res)=>{
      res.writeHead(200,{'Content-Type':'application/json'});res.write('{');started()
    },async url=>{
      const c = new AbortController(), flight=loadWfsViewport(source(url),bbox,{signal:c.signal})
      await received;c.abort()
      await expect(flight).rejects.toMatchObject({name:'AbortError'})
      await expect(loadWfsViewport(source(url),bbox,{signal:c.signal})).rejects.toMatchObject({name:'AbortError'})
    })
  })
  it('uses one deadline across pages; distinguishes a partial result from no completed page', async () => {
    let stallFirst = false
    await withServer((req,res)=>{
      if(!stallFirst && new URL(req.url!,'http://127.0.0.1').searchParams.get('startIndex')==='0')
        json(res,page([row('first')],{numberMatched:99}))
      else {res.writeHead(200,{'Content-Type':'application/json'});res.write('{')}
    },async url=>{
      expect(await loadWfsViewport(source(url),bbox,{...options(),limits:{timeoutMs:750}}))
        .toMatchObject({status:'partial', reason:'time-limit',data:{features:[row('first')]}})
      stallFirst=true
      await expect(loadWfsViewport(source(url),bbox,{...options(),limits:{timeoutMs:100}})).rejects.toThrow(/timed out/)
    })
  })
  it('forbids loosening hard limits', async () => {
    await expect(loadWfsViewport(source('http://127.0.0.1'),bbox,{...options(),limits:{maxPages:WFS_LIMITS.maxPages+1}}))
      .rejects.toThrow(/resource limit/)
  })
})
