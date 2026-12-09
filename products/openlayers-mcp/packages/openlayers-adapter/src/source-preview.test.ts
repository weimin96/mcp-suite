import {afterEach,describe,expect,it,vi} from 'vitest'
import {BusinessLayers} from './business-layer.js'
import {readPreviewTile,previewBusinessSource} from './source-preview.js'
import type {MapViewState} from '@openlayers-mcp/contracts'
import type OlMap from 'ol/Map.js'

const camera:MapViewState={center:[113,22],bounds:[112.99,21.99,113.01,22.01],rotation:0,zoom:12,projection:'EPSG:3857'}
const row={type:'Feature',id:'a',properties:{field:'private sample value'},geometry:{type:'Point',coordinates:[113,22]}}
afterEach(()=>vi.unstubAllGlobals())
describe('operator preview of configured sources',()=>{
  it('previews only a fixed catalog ID; no writes or arbitrary URLs',async()=>{
    const network=vi.fn();vi.stubGlobal('fetch',network)
    const map={getView:()=>({getCenter:()=>[0,0]})} as unknown as OlMap
    const catalog=new BusinessLayers(map,{getVector:()=>undefined,baseStyle:()=>{throw Error()},colorStyle:()=>{throw Error()}})
    catalog.configure([])
    expect(()=>catalog.preview('http://elsewhere.invalid/',camera,new AbortController().signal)).toThrow(/未在/)
    expect(network).not.toHaveBeenCalled()
  })
  it('caps remote samples, omits credentials, returns schema + identifiers not raw private attributes',async()=>{
    const network=vi.fn(()=>Promise.resolve(Response.json({type:'FeatureCollection',features:[row,{...row,id:7},{...row,id:'7'}],numberMatched:999})))
    vi.stubGlobal('fetch',network)
    const r=await previewBusinessSource({kind:'wfs',id:'r',name:'Rows',typeName:'map:rows',url:'http://fixture.invalid/wfs'},
      camera,[0,0],()=>{throw Error()},new AbortController().signal)
    expect(r).toEqual({kind:'features',count:3,partial:true,rows:['a',7,'7'].map(id=>({id,geometry:'Point',fields:['field']}))})
    expect(network).toHaveBeenCalledTimes(1)
    const [u,init]=(network.mock.calls[0] as unknown as [URL,RequestInit]);expect(u.searchParams.get('count')).toBe('3')
    expect(init).toMatchObject({credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'})
  })
  it('does not probe WFS in an overview or a cancelled session',async()=>{
    const network=vi.fn();vi.stubGlobal('fetch',network)
    const src={kind:'wfs' as const,id:'r',name:'Rows',typeName:'map:rows',url:'/wfs'}
    await expect(previewBusinessSource(src,{...camera,zoom:4},[0,0],()=>{throw Error()},new AbortController().signal)).rejects.toThrow(/放大/)
    await expect(previewBusinessSource(src,camera,[0,0],()=>{throw Error()},AbortSignal.abort())).rejects.toThrow()
    expect(network).not.toHaveBeenCalled()
  })
  it('rejects a streamed oversized tile, markup, unsupported headers and impossible dimensions before decoding',async()=>{
    const bitmap=vi.fn();vi.stubGlobal('createImageBitmap',bitmap)
    const image=(data:Uint8Array)=>new Response(new Blob([new Uint8Array(data).buffer]),{headers:{'content-type':'image/png'}})
    await expect(readPreviewTile(image(new Uint8Array(512*1024+1)))).rejects.toThrow(/512/)
    await expect(readPreviewTile(Response.json({error:'server exception'}))).rejects.toThrow(/PNG/)
    const huge=new Uint8Array(24),v=new DataView(huge.buffer)
    for(const [off,n] of [[0,0x89504e47],[4,0x0d0a1a0a],[8,13],[12,0x49484452],[16,0x7fffffff],[20,256]] as const)v.setUint32(off,n)
    await expect(readPreviewTile(image(huge))).rejects.toThrow(/1024/);expect(bitmap).not.toHaveBeenCalled()
  })
})
