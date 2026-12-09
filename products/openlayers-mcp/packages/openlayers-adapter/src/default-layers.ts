import type OlMap from 'ol/Map.js'
import LayerGroup from 'ol/layer/Group.js'
import type TileLayer from 'ol/layer/Tile.js'
import {businessCatalogSchema, type DefaultLayerNode} from '@openlayers-mcp/contracts'
import {makeBusinessTileLayer} from './business-layer.js'

export type LayerPresentation = {visible:boolean; opacity:number}
type Entry = {layer:TileLayer; fingerprint:string}

export class DefaultMapLayers {
  // One group at a fixed depth, separate from document layers (zIndex 10).
  private readonly group = new LayerGroup({zIndex:2,properties:{managed:false}})
  private entries = new Map<string,Entry>()
  constructor(map:OlMap) { map.addLayer(this.group) }

  replace(nodes:readonly DefaultLayerNode[], overrides:ReadonlyMap<string,Partial<LayerPresentation>>):void {
    const prepared = new Map<string,Entry>()
    const display = new Map<string,LayerPresentation>()
    const visit = (node: DefaultLayerNode) => {
      if (node.kind === 'group') { node.children.forEach(visit); return }
      const fingerprint = JSON.stringify(node.source)
      const old = this.entries.get(node.id)
      const entry = old && old.fingerprint === fingerprint ? old : {
        fingerprint,layer:makeBusinessTileLayer(businessCatalogSchema.element.parse({...node.source,id:node.id,name:node.name})),
      }
      prepared.set(node.id,entry)
      const p = overrides.get(node.id)
      display.set(node.id,{visible:p?.visible ?? node.visible,opacity:p?.opacity ?? node.opacity})
    }
    try { nodes.forEach(visit) } catch (error) {
      for (const [id,entry] of prepared) if (this.entries.get(id) !== entry) this.release(entry)
      throw error
    }
    // Atomic validation above: malformed revisions leave the last successful scene intact.
    this.group.getLayers().clear()
    for (const [id,entry] of this.entries) if (prepared.get(id) !== entry) this.release(entry)
    this.entries = prepared
    for (const [id,entry] of prepared) {
      this.present(id,display.get(id)!)
      this.group.getLayers().push(entry.layer)
    }
  }

  present(id:string, value:LayerPresentation):void {
    const e = this.entries.get(id)
    if (!e) return
    e.layer.setVisible(value.visible)
    e.layer.setOpacity(value.opacity)
  }

  private release(e:Entry):void {
    e.layer.getSource()?.dispose()
    e.layer.dispose()
  }
  dispose():void { this.replace([],new Map()); this.group.dispose() }
}
