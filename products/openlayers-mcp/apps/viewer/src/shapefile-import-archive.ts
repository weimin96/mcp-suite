import { Unzip, UnzipInflate, unzipSync, type UnzipFileInfo } from 'fflate'

const MiB = 1024 * 1024
export const MAX_SHP_ZIP_BYTES = 8 * MiB
const MAX_TOTAL = 16 * MiB
const MAX_MEMBERS = 32
const MAX_MEMBER = 8 * MiB
const PART_LIMITS: Record<string,number> = { shp: MAX_MEMBER, dbf: MAX_MEMBER, prj: 16 * 1024, cpg: 80 }
const SIDECARS = new Set(['shx','qix','sbn','sbx','fbn','fbx','ain','aih','ixs','mxs','atx'])
type Entry = { meta: UnzipFileInfo; part?: string }
type Parts = Map<string, Uint8Array<ArrayBuffer>>

/** Never expose a URL or filesystem path. Read the central directory first, with extraction disabled.
 * Then check actual emitted bytes in streaming mode, not just the sizes asserted by the archive. */
export async function readShapefileParts(file: Blob): Promise<Parts> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_SHP_ZIP_BYTES)
    throw new RangeError('Shapefile ZIP must be between 1 byte and 8 MiB')
  const data = new Uint8Array(await file.arrayBuffer())
  if (data.length !== file.size) throw new Error('Shapefile ZIP size changed while reading')

  const entries = new Map<string,Entry>(), found = new Set<string>()
  let total = 0, stem: string | undefined
  unzipSync(data,{filter(meta) {
    const { name, originalSize: size, compression } = meta
    if (entries.size >= MAX_MEMBERS || !Number.isSafeInteger(size) || size < 0
      || size > MAX_MEMBER || (total += size) > MAX_TOTAL) throw new RangeError('Shapefile ZIP exceeds size or entry limits')
    if (compression !== 0 && compression !== 8) throw new Error('Unsupported ZIP compression')
    const key=name.toLowerCase()
    if (key.length > 512 || !key || /[\\:\x00-\x1f]/.test(key) || key.startsWith('/') || key.split('/').some(s=>s==='..' || s==='.'))
      throw new Error('Invalid member name in shapefile ZIP')
    if (entries.has(key)) throw new Error('Duplicate member in shapefile ZIP')
    const entry: Entry = { meta }
    entries.set(key,entry)
    if (key.endsWith('/') || key.startsWith('__macosx/') || key.split('/').pop() === '.ds_store') return false
    // GIS metadata and spatial indexes are not input to parsing. Do not allow a second dataset.
    const match = /^(.*)\.(shp\.xml|[^./]+)$/.exec(key)
    if (!match) throw new Error('ZIP must contain a single shapefile dataset')
    const nameStem = match[1]!, ext = match[2]!
    if (!nameStem || nameStem.endsWith('/') || (!Object.hasOwn(PART_LIMITS,ext) && !SIDECARS.has(ext) && ext!=='shp.xml'))
      throw new Error('ZIP must contain only one shapefile dataset and its sidecars')
    if (stem !== undefined && stem !== nameStem) throw new Error('ZIP contains more than one shapefile dataset')
    stem = nameStem
    if (Object.hasOwn(PART_LIMITS,ext)) {
      if (size > PART_LIMITS[ext]!) throw new RangeError('Shapefile ' + ext + ' exceeds size limit')
      entry.part=ext
      found.add(ext)
    }
    return false
  }})
  for (const required of ['shp','dbf','prj']) if (!found.has(required)) throw new Error('Shapefile ZIP is missing .' + required)

  const seen = new Set<string>(), parts: Parts = new Map()
  const unzip = new Unzip(member => {
    const key = member.name.toLowerCase(), entry = entries.get(key)
    if (!entry || seen.has(key) || entry.meta.name !== member.name || entry.meta.compression !== member.compression)
      throw new Error('Inconsistent shapefile ZIP members')
    seen.add(key)
    if (!entry.part) return // never decompress unused indexes/metadata
    const part = entry.part, expected = entry.meta.originalSize
    if (member.originalSize !== undefined && member.originalSize !== expected) throw new Error('Inconsistent ZIP member size')
    const output = new Uint8Array(expected)
    let n = 0
    member.ondata = (err,chunk,last) => {
      if (err) throw err
      if (chunk.length > expected - n) throw new RangeError('Shapefile ZIP expanded beyond declared size')
      output.set(chunk,n)
      n += chunk.length
      if (last) {
        if (n !== expected) throw new Error('Incomplete shapefile ZIP member')
        parts.set(part,output)
      }
    }
    member.start()
  })
  unzip.register(UnzipInflate)
  // Bound the largest allocation made by the inflater for a single input chunk, even on bad metadata.
  for (let i = 0; i < data.length; i += 2048)
    unzip.push(data.subarray(i,i+2048),i+2048 >= data.length)
  if (seen.size !== entries.size || found.size !== parts.size) throw new Error('Incomplete shapefile ZIP')
  return parts
}
