import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createDefaultLayerReader, validateDefaultLayerTree, MAX_DEFAULT_LAYER_BYTES, type ControlConfig, type PublishedDefaultLayerTree } from '@mcp-suite/control-client'

export type CesiumCatalogReader = () => Promise<PublishedDefaultLayerTree | null>

// Local config is operator-provided UTF-8 JSON, never a URL supplied by a client.
// No path lookup or local config read occurs at all in managed mode.
export function createCesiumCatalogReader(control: ControlConfig | null, file?: string,inline?:string): CesiumCatalogReader {
  if(inline!==undefined){
    if(control||file)throw Error('Conflicting default-layer config')
    const tree=validateDefaultLayerTree(JSON.parse(inline),'cesium')
    const revision=createHash('sha256').update(inline).digest().readUIntBE(0,6)||1
    return async()=>({tree,revision})
  }
  if (control) return createDefaultLayerReader(control, 'cesium')
  if (!file) return async () => null
  let active: ReturnType<CesiumCatalogReader> | undefined
  let last: PublishedDefaultLayerTree | undefined
  async function readLocal(): ReturnType<CesiumCatalogReader> {
    const handle = await open(file!, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > MAX_DEFAULT_LAYER_BYTES || !stat.size) throw new Error('Invalid Cesium catalog file')
      const bytes = Buffer.alloc(stat.size + 1)
      let length = 0
      while (length < bytes.length) {
        const read = await handle.read(bytes, length, bytes.length - length, length)
        if (!read.bytesRead) break
        length += read.bytesRead
      }
      if (length !== stat.size) throw new Error('Cesium catalog changed while reading')
      const contents = bytes.subarray(0, length)
      const revision = createHash('sha256').update(contents).digest().readUIntBE(0, 6) || 1
      if (last?.revision === revision) return last
      const tree = validateDefaultLayerTree(JSON.parse(contents.toString('utf8')), 'cesium')
      last = {revision, tree}
      return last
    } finally { await handle.close() }
  }
  return () => active ??= readLocal().finally(() => { active = undefined })
}
