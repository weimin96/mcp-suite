import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createDefaultLayerReader } from '@mcp-suite/control-client'
import { isControlSessionId, type ControlConfig } from '@mcp-suite/map-connection/server'
import { validateDefaultLayerTree, type DefaultLayerManifest } from '@openlayers-mcp/contracts'

export interface DefaultLayerProvider { read(sessionId: string): Promise<DefaultLayerManifest> }
const none: DefaultLayerManifest = { mode:'none', revision:null, tree:null }

// The source is fixed when the Runtime starts. A failed control request must
// never switch the viewer to a local file, nor disclose a product-wide tree
// to a legacy, unscoped session on a managed Runtime.
export function createDefaultLayerProvider(control: ControlConfig | null, file: string | undefined,inline?:string): DefaultLayerProvider {
  if(inline!==undefined){
    if(control||file)throw new Error('Inline default layers cannot be combined with legacy configuration')
    const tree=validateDefaultLayerTree(JSON.parse(inline),'openlayers')
    const revision=createHash('sha256').update(JSON.stringify(tree)).digest('hex')
    return {async read(){return {mode:'standalone',revision,tree}}}
  }
  if (control) {
    const read = createDefaultLayerReader(control, 'openlayers')
    return { async read(id) {
      if (!isControlSessionId(id)) return none
      const released = await read()
      return { mode:'managed', revision:released ? String(released.revision) : null, tree:released?.tree ?? null }
    } }
  }
  if (file === undefined) return { async read() { return none } }
  if (!file.trim()) throw new Error('OPENLAYERS_DEFAULT_LAYERS_PATH must be a non-empty file path')
  // One bounded file read per refresh burst regardless of the number of viewers.
  let last: DefaultLayerManifest | undefined
  let failed = false
  let pending: Promise<DefaultLayerManifest> | undefined
  let next = 0
  async function readFileTree(): Promise<DefaultLayerManifest> {
    const handle = await open(file!, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 512 * 1024) throw new Error('Invalid default layer file size or type')
      // Read no more than the configured limit even if the file grows after stat().
      const bytes = Buffer.alloc(512 * 1024 + 1)
      let n = 0
      while (n < bytes.length) {
        const { bytesRead } = await handle.read(bytes, n, bytes.length - n)
        if (!bytesRead) break
        n += bytesRead
      }
      if (n === bytes.length) throw new Error('Default layer file too large')
      const tree = validateDefaultLayerTree(JSON.parse(bytes.toString('utf8',0,n)), 'openlayers')
      const revision = createHash('sha256').update(JSON.stringify(tree)).digest('hex')
      return { mode:'standalone',revision,tree }
    } finally { await handle.close() }
  }
  return { async read() {
    if (pending) return pending
    if (!failed && last && Date.now() < next) return last
    if (Date.now() < next) throw new Error('Default layer configuration unavailable')
    next = Date.now() + 1000
    pending = readFileTree().then(value => { failed=false; return last=value },error=>{failed=true;throw error})
      .finally(() => { pending = undefined })
    return pending
  } }
}
