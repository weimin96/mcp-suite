// Read-only GetFeature fixture, not an OGC server. Only serves the checked-in synthetic data.
import {once} from 'node:events'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {pathToFileURL} from 'node:url'

const crs = 'urn:ogc:def:crs:OGC:1.3:CRS84'
const read = async name => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'))
const allowed = new Set(['service', 'version', 'request', 'typenames', 'outputformat', 'srsname', 'bbox', 'startindex', 'count'])
const number = value => value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(+value) ? +value : NaN

// This fixture implements envelope overlap. For the fixture points, horizontal segment
// and solid axis-aligned rectangles it is also exact geometry/viewport intersection.
function envelope({type,coordinates}) {
  const vertices = type === 'Polygon' ? coordinates[0] : type === 'LineString' ? coordinates : [coordinates]
  const x = vertices.map(p => p[0]), y = vertices.map(p => p[1])
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)]
}

function parseBbox(value) {
  const fields = value?.split(',')
  if (fields?.length !== 5 || fields.pop() !== crs || fields.some(s => !s.trim())) return
  const [w, s, e, n] = fields.map(Number)
  if ([w, s, e, n].every(Number.isFinite) && -180 <= w && w < e && e <= 180 && -90 <= s && s < n && n <= 90)
    return [w, s, e, n]
}

export async function startSyntheticWfs() {
  const manifest = await read('manifest.json')
  const types = new Map(), requests = []
  const typeNames = {}
  for (const {id, file} of manifest.layers) {
    const rows = (await read(file)).features
    const overrides = new Map((manifest.localIdOverrides[id] ?? []).map(({localId, sourceId}) => [localId, sourceId]))
    typeNames[id] = 'synthetic:' + id
    types.set(typeNames[id], rows.map(f => ({
      feature: overrides.has(f.id) ? {...f, id:overrides.get(f.id)} : f, extent:envelope(f.geometry),
    })))
  }
  const server = createServer((req, res) => {
    const endpoint = new URL('http://127.0.0.1')
    let url
    try {url = new URL(req.url, endpoint)} catch {res.writeHead(400).end(); return}
    const q = new Map()
    let unknown = false
    for (const [key,value] of url.searchParams) {
      const name = key.toLowerCase()
      if (!allowed.has(name) || q.has(name)) unknown = true
      q.set(name, value)
    }
    const method = req.method, request = q.get('request') ?? null, typeName = q.get('typenames') ?? null
    const startIndex = number(q.get('startindex')), count = number(q.get('count')), bbox = parseBbox(q.get('bbox'))
    requests.push({method, request, typeName, startIndex:isNaN(startIndex) ? null : startIndex,
      count:isNaN(count) ? null : count, bbox:bbox ?? null})
    if (requests.length > 256) requests.shift()
    const fail = (code,text) => res.writeHead(code, {'content-type':'text/plain; charset=utf-8'}).end(text)
    res.setHeader('cache-control', 'no-store')
    res.setHeader('vary', 'Origin')
    const origin = req.headers.origin
    if (origin !== undefined) {
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(origin)) return fail(403, 'Loopback Viewer origins only')
      res.setHeader('access-control-allow-origin', origin)
    }
    if (url.pathname !== '/wfs') return fail(404, 'Unknown fixture endpoint')
    if (method !== 'GET') {res.setHeader('allow','GET'); return fail(405, 'Read-only fixture')}
    if (unknown || q.get('service') !== 'WFS' || q.get('version') !== '2.0.0' || request !== 'GetFeature' ||
        q.get('outputformat') !== 'application/json' || q.get('srsname') !== crs || !bbox ||
        !Number.isSafeInteger(startIndex) || !Number.isSafeInteger(count) || count < 1 || count > 250)
      return fail(400, 'Expected a bounded WFS 2.0.0 CRS84 GetFeature request')
    const rows = types.get(typeName)
    if (!rows) return fail(404, 'Unknown synthetic layer')
    const matches = rows.filter(({extent:[w,s,e,n]}) => e >= bbox[0] && w <= bbox[2] && n >= bbox[1] && s <= bbox[3])
    const features = matches.slice(startIndex,startIndex + count).map(row => row.feature)
    res.writeHead(200, {'content-type':'application/geo+json'}).end(JSON.stringify({
      type:'FeatureCollection',numberMatched:matches.length,numberReturned:features.length,features,
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url:'http://127.0.0.1:' + server.address().port + '/wfs', typeNames:Object.freeze(typeNames),
    get requests() {return structuredClone(requests)},
    close:() => new Promise((resolve,reject) => server.close(err => err ? reject(err) : resolve())),
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const wfs = await startSyntheticWfs()
  console.log(JSON.stringify({url:wfs.url, typeNames:wfs.typeNames}))
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => void wfs.close())
}
