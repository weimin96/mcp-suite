export const controlProducts=['modra','cesium','openlayers'] as const;
export type ControlProduct=typeof controlProducts[number];
export type MapProduct=Exclude<ControlProduct,'modra'>;
export const isControlProduct = (value:unknown):value is ControlProduct => controlProducts.some(product => product === value)
export const isMapProduct = (value:unknown):value is MapProduct => isControlProduct(value) && value !== 'modra'
export const isControlUuid = (value:unknown):value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
export const isControlKey = (value:unknown):boolean => typeof value === 'string' && value.startsWith('mcpctl_')
export const hasControlKeyPrefix = (value:unknown,product:ControlProduct):value is string =>
  typeof value === 'string' && (isControlKey(value) || (product === 'modra' && value.startsWith('modra_sk_')))

/** The current control plane always returns the credential generation as well as its space. */
export type ControlGrant = {spaceId:string;keyId:string}
/** Original map authorities only returned spaceId. Absence is distinct from a malformed ID. */
export type ControlGrantReply = {spaceId:string;keyId?:string}
export type ControlIntrospection = {active:boolean}
export type HeartbeatAcknowledgement = {ok:true}

export function controlRecord(value:unknown):Record<string,unknown>|undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined
}

export function readControlGrantReply(value:unknown):ControlGrantReply|undefined {
  const reply=controlRecord(value)
  if (!reply || !isControlUuid(reply.spaceId) || (reply.keyId !== undefined && !isControlUuid(reply.keyId))) return undefined
  const spaceId=reply.spaceId.toLowerCase()
  return reply.keyId === undefined ? {spaceId} : {spaceId,keyId:reply.keyId.toLowerCase()}
}

/** Compatibility contract of the standalone Modra monitor. */
export type RuntimeSummary={
  product:ControlProduct;
  state:'reachable'|'unavailable'|'unconfigured';
  lastApiActivityAt:string|null;
  viewerConnected:number|null;
  viewerReady:number|null;
};

export const runtimeCounterNames=['mcpSessions','viewerConnected','viewerReady','inFlightRequests'] as const
/** null means the adapter does not observe this counter; zero is a real measurement. */
export type RuntimeCounters = Record<typeof runtimeCounterNames[number], number|null>
export type RuntimeHeartbeat = RuntimeCounters & {instanceId:string}
export type RuntimeHeartbeatRequest = RuntimeHeartbeat & {product:ControlProduct}
export type RuntimeInstanceObservation = RuntimeHeartbeat & {lastHeartbeatAt:string}
export type RuntimeObservation = RuntimeCounters & {
  product:ControlProduct
  state:'reachable'|'unavailable'|'unconfigured'
  lastHeartbeatAt:string|null
  instances:RuntimeInstanceObservation[]
}
export type RuntimeMonitorOverview = {runtimes:RuntimeObservation[]}

type HeartbeatValidation = {heartbeat:RuntimeHeartbeat} | {error:'instance'|'counter'|'readiness'}
const heartbeatFields = new Set<string>(['product','instanceId',...runtimeCounterNames])
export function readRuntimeHeartbeat(value:unknown):HeartbeatValidation {
  const record=controlRecord(value)
  if (!record || typeof record.instanceId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(record.instanceId) ||
    Object.keys(record).some(key => !heartbeatFields.has(key))) return {error:'instance'}
  const counts={} as RuntimeCounters
  for (const key of runtimeCounterNames) {
    const count=record[key]
    if (count !== null && !(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && count <= 2_147_483_647)) return {error:'counter'}
    counts[key]=count
  }
  if (counts.viewerConnected !== null && counts.viewerReady !== null && counts.viewerReady > counts.viewerConnected) return {error:'readiness'}
  return {heartbeat:{instanceId:record.instanceId,...counts}}
}

/** Public, versioned configuration; node IDs are stable within one product only.
 * Array order is display order. Sources are loaded by the viewer, never by the control plane.
 * The two products can evolve their supported source profiles independently. */
export type DefaultLayerSource =
  | {kind:'xyz';url:string;maxZoom?:number}
  | {kind:'wms';url:string;layers:string;version:'1.1.1'|'1.3.0';styles?:string;format?:'image/png'|'image/jpeg'}
  | {kind:'wmts';url:string;layer:string;style:string;matrixSet:string;matrixIds:string[];format?:'image/png'|'image/jpeg'}
export type DefaultLayerNode =
  | {kind:'group';id:string;name:string;children:DefaultLayerNode[]}
  | {kind:'layer';id:string;name:string;visible:boolean;opacity:number;source:DefaultLayerSource}
export type DefaultLayerTree = {schemaVersion:1;product:MapProduct;nodes:DefaultLayerNode[]}
export type PublishedDefaultLayerTree = {revision:number;tree:DefaultLayerTree}
/** Catalog generation of one control-plane database. It travels as a response header so that
 * the publication body stays exactly `{revision,tree}` for already deployed Runtimes, which
 * reject any other field count. A restore of an older database brings back an older epoch, so
 * the generation must be rotated before running Runtimes accept the restored revisions again. */
export const CATALOG_EPOCH_HEADER = 'X-MCP-Catalog-Epoch'
/** Opaque 32-character lowercase hex token; a UUIDv4 without dashes. */
export const isCatalogEpoch = (value:unknown):value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
export const MAX_DEFAULT_LAYER_BYTES = 128 * 1024
export const MAX_DEFAULT_LAYER_NODES = 256
export const MAX_DEFAULT_LAYER_DEPTH = 8

function invalid(field:string):never { throw new Error('Invalid default layer tree: ' + field) }
function object(x:unknown):Record<string,unknown> {
  if (!x || typeof x!=='object' || Array.isArray(x) || (Object.getPrototypeOf(x)!==null && Object.getPrototypeOf(x)!==Object.prototype))
    return invalid('object')
  return x as Record<string,unknown>
}
const hasOwn = (o:object,key:string):boolean => Object.prototype.hasOwnProperty.call(o,key)
function keys(o:Record<string,unknown>,required:string[],optional:string[]=[]):void {
  if (!required.every(k=>hasOwn(o,k)) || Object.keys(o).some(k=>!required.includes(k)&&!optional.includes(k))) invalid('fields')
}
const badText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
function text(v:unknown,n:number):v is string {
  return typeof v==='string' && v.length>0 && v.length<=n && v.trim()===v && !badText.test(v)
}
function checkUrl(value:unknown,xyz:boolean):void {
  if (!text(value,2048) || /[?#\\\s]/u.test(value)) return invalid('public source URL')
  const relative = value.startsWith('/') && !value.startsWith('//')
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1]
  if (!relative && (!authority || /[{}@%]/u.test(authority))) invalid('public source origin')
  let url:URL
  try {url=new URL(value,'https://catalog.invalid')} catch {return invalid('public source URL')}
  if (!['http:','https:'].includes(url.protocol) || !url.hostname || url.username || url.password) invalid('public source origin')
  if (xyz) {
    if (!value.includes('{z}') || !value.includes('{x}') || value.includes('{y}')===value.includes('{-y}') ||
        /[{}]/u.test(value.replace(/\{(?:z|x|y|-y)\}/g,''))) invalid('XYZ template')
  } else if (/[{}]/u.test(value)) invalid('service endpoint')
}
const serviceKey = (v:unknown):v is string => text(v,200) && /^[\p{L}\p{N}_.:/ -]+$/u.test(v)
function checkSource(input:unknown,product:MapProduct):void {
  const o=object(input)
  if (o.kind==='xyz') {
    keys(o,['kind','url'],['maxZoom'])
    if (hasOwn(o,'maxZoom') && !(typeof o.maxZoom==='number' && Number.isInteger(o.maxZoom) && o.maxZoom>=0 && o.maxZoom<=28))
      invalid('XYZ zoom')
    return checkUrl(o.url,true)
  }
  if (product!=='openlayers') invalid('unsupported source for product')
  if (o.kind==='wms') {
    keys(o,['kind','url','layers','version'],['styles','format'])
    if (!text(o.layers,512) || !o.layers.split(',').every(serviceKey) || !(o.version==='1.1.1' || o.version==='1.3.0'))
      return invalid('WMS parameters')
    if (hasOwn(o,'styles') && !(typeof o.styles==='string' && o.styles.length<=512 &&
      (o.styles==='' || (o.styles.split(',').length===o.layers.split(',').length && o.styles.split(',').every(s=>s==='' || serviceKey(s))))))
      invalid('WMS styles')
  } else if (o.kind==='wmts') {
    keys(o,['kind','url','layer','style','matrixSet','matrixIds'],['format'])
    if (![o.layer,o.style,o.matrixSet].every(serviceKey) || !Array.isArray(o.matrixIds) || !o.matrixIds.length ||
      o.matrixIds.length>29 || Array.from(o.matrixIds).some(v=>!serviceKey(v)) || new Set(o.matrixIds).size!==o.matrixIds.length)
      invalid('WMTS parameters')
  } else return invalid('unsupported source for product')
  if (hasOwn(o,'format') && !(o.format==='image/png' || o.format==='image/jpeg')) invalid('image format')
  checkUrl(o.url,false)
}

/** Strictly validate untrusted JSON without echoing submitted field values (including secrets). */
export function validateDefaultLayerTree(input:unknown,expectedProduct:MapProduct):DefaultLayerTree {
  const tree=object(input)
  keys(tree,['schemaVersion','product','nodes'])
  if (tree.schemaVersion!==1 || !isMapProduct(expectedProduct) || tree.product!==expectedProduct) invalid('schema version or product')
  const ids=new Set<string>()
  function walk(list:unknown,depth:number):void {
    if (!Array.isArray(list) || list.length>MAX_DEFAULT_LAYER_NODES-ids.size || (list.length && depth>MAX_DEFAULT_LAYER_DEPTH))
      invalid('tree size or depth')
    for (const entry of list) {
      const o=object(entry)
      if (typeof o.id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(o.id) ||
          ['__proto__','prototype','constructor'].includes(o.id) || ids.has(o.id)) invalid('unique node ID')
      ids.add(o.id)
      if (ids.size>MAX_DEFAULT_LAYER_NODES || !text(o.name,200)) invalid('node limit or name')
      if (o.kind==='group') {
        keys(o,['kind','id','name','children'])
        walk(o.children,depth+1)
      } else if (o.kind==='layer') {
        keys(o,['kind','id','name','visible','opacity','source'])
        if (typeof o.visible!=='boolean' || typeof o.opacity!=='number' || !Number.isFinite(o.opacity) || o.opacity<0 || o.opacity>1)
          invalid('layer display')
        checkSource(o.source,expectedProduct)
      } else invalid('node kind')
    }
  }
  walk(tree.nodes,1)
  // Only serialize after validating bounded, acyclic JSON structure.
  if (new TextEncoder().encode(JSON.stringify(tree)).byteLength>MAX_DEFAULT_LAYER_BYTES) invalid('encoded byte limit')
  return tree as DefaultLayerTree
}
