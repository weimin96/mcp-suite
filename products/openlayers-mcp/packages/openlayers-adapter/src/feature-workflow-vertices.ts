import Collection from 'ol/Collection.js'
import type Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import Select from 'ol/interaction/Select.js'
import Modify from 'ol/interaction/Modify.js'
import type OlMap from 'ol/Map.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import type {Style} from 'ol/style.js'
import {readFeatureGeometry} from './geojson-layer.js'
import {FeatureSnap, originalVertices, writeGestureGeometry} from './feature-snap.js'

type Ref={layerId:string;featureId:string|number}
export function installVertexEditor(map:OlMap,style:Style,snap:FeatureSnap,onEdit:(data:Ref & {expectedRevision:string;geometry:unknown})=>void,onMessage:(message:string)=>void) {
  // Modify a detached clone, never the business layer. MCP reads, snapshots,
  // navigation and concurrent edits cannot see an unfinished pointer gesture.
  const drafts=new Collection<Feature<Geometry>>()
  const overlay=new VectorLayer({source:new VectorSource({features:drafts,wrapX:false}),style})
  overlay.setZIndex(10000)
  const select=new Select({layers:layer=>layer.get('managed')===true&&!layer.get('readOnlyViewport'),style:null,hitTolerance:6})
  const modify=new Modify({features:drafts,pixelTolerance:10})
  let editing:(Ref & {expectedRevision:string})|undefined
  let originals:ReturnType<typeof originalVertices>|undefined
  const reset=()=>{editing=undefined;originals=undefined;snap.excluded=undefined;snap.captured.clear();drafts.clear();select.getFeatures().clear()}
  select.on('select',event=>{
    const feature=event.selected[0]
    if (!feature) return
    const id=feature.getId(),layerId=select.getLayer(feature)?.get('id')
    if(id===undefined||typeof layerId!=='string') return
    reset()
    try {
      const {geometry,revision}=readFeatureGeometry(feature)
      // OL cannot infer survey Z/M for newly inserted vertices. Editing via the
      // coordinate form is lossless; never substitute zero or silently flatten.
      const hasExtra=(node:unknown):boolean=>Array.isArray(node) && (typeof node[0]==='number'?node.length>2:node.some(hasExtra))
      if (!geometry || geometry.type==='GeometryCollection' || hasExtra(geometry.coordinates))
        throw new Error('该几何请使用「编辑几何」保留坐标维度和集合结构')
      editing={layerId,featureId:id,expectedRevision:revision}
      snap.excluded=feature
      originals=originalVertices(feature)
      drafts.push(feature.clone())
      onMessage('拖动顶点或线段上的中点；Alt + 单击删除顶点')
    } catch(error){onMessage(error instanceof Error?error.message:'无法打开顶点编辑')}
  })
  modify.on('modifyend',()=>{
    const target=editing, geom=drafts.item(0)?.getGeometry()
    if (!target || !geom) return
    try {
      const geometry=writeGestureGeometry(geom,originals,snap.captured)
      reset()
      onEdit({...target,geometry})
    } catch(error){reset();onMessage(error instanceof Error?error.message:'顶点修改失败')}
  })
  map.addLayer(overlay);map.addInteraction(select);map.addInteraction(modify)
  return ()=>{map.removeInteraction(modify);map.removeInteraction(select);map.removeLayer(overlay);reset();overlay.dispose()}
}
