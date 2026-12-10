import { describe, expect, it } from 'vitest'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { applyLayerMetadataPatch, LayerPatchError, parseLayerMetadataPatch } from './layer-patch.js'

const feature = (id: number) => ({ type: 'Feature' as const, id, geometry: null })
const layers = (): MapSessionSnapshot['layers'] => [
  { id:'roads', name:'Roads', type:'geojson', visible:true, style:{color:'#111111'},
    data:{type:'FeatureCollection',features:[feature(1)]} },
  { id:'parks', name:'Parks', type:'polygon', visible:false, opacity:0.5,
    style:{fillOpacity:0.4,fieldStyle:{field:'kind',categories:[{value:'park',color:'#22aa44'}],fallback:'#999999'}},
    data:{type:'FeatureCollection',features:[feature(2)]} },
]

describe('layer metadata patch contract', () => {
  it('accepts only whitelisted fields and bounded values', () => {
    expect(parseLayerMetadataPatch({layerId:'roads',visible:false})).toEqual({layerId:'roads',visible:false})
    expect(parseLayerMetadataPatch({layerId:'roads',opacity:0})).toEqual({layerId:'roads',opacity:0})
    expect(parseLayerMetadataPatch({layerId:'roads',index:1})).toEqual({layerId:'roads',index:1})
    expect(parseLayerMetadataPatch({layerId:'roads',name:'  主干道  '})).toEqual({layerId:'roads',name:'主干道'})
    expect(parseLayerMetadataPatch({layerId:'roads',fieldStyle:null})).toEqual({layerId:'roads',fieldStyle:null})
    expect(parseLayerMetadataPatch({layerId:'roads',visible:true,opacity:0.5,index:0,name:'n'}))
      .toEqual({layerId:'roads',visible:true,opacity:0.5,index:0,name:'n'})
    for (const bad of [
      {}, {layerId:'roads'}, {layerId:''}, {layerId:'x'.repeat(129)}, {layerId:1},
      {layerId:'roads',visible:'true'}, {layerId:'roads',visible:1},
      {layerId:'roads',opacity:1.01}, {layerId:'roads',opacity:-0.01}, {layerId:'roads',opacity:Number.NaN},
      {layerId:'roads',opacity:Number.POSITIVE_INFINITY}, {layerId:'roads',opacity:'0.5'},
      {layerId:'roads',index:-1}, {layerId:'roads',index:1.5}, {layerId:'roads',index:256},
      {layerId:'roads',name:'   '}, {layerId:'roads',name:'x'.repeat(201)},
      {layerId:'roads',fieldStyle:{field:'kind',categories:[],fallback:'#000000'}},
      {layerId:'roads',fieldStyle:{field:'kind',categories:[{value:'a',color:'red'}],fallback:'#000000'}},
      {layerId:'roads',fieldStyle:{field:'kind',categories:[{value:'a',color:'#000000'},{value:'a',color:'#111111'}],fallback:'#000000'}},
      {layerId:'roads',fieldStyle:{field:'kind',categories:[{value:'a',color:'#000000'}],fallback:'#000000',extra:true}},
      {layerId:'roads',fieldStyle:{field:'kind',categories:[{value:'a',color:'#000000'}]}},
      // Content and identity can never travel in a metadata patch.
      {layerId:'roads',data:{type:'FeatureCollection',features:[]}},
      {layerId:'roads',type:'raster'}, {layerId:'roads',sourceId:'other'}, {id:'roads',visible:true},
      {layerId:'roads',visible:true,extra:true},
    ]) {
      expect(() => parseLayerMetadataPatch(bad)).toThrow(LayerPatchError)
    }
  })

  it('changes only the target layer and leaves other documents byte-identical', () => {
    const source = layers()
    const before = JSON.stringify(source[0])
    const next = applyLayerMetadataPatch(source, {layerId:'roads',visible:false,opacity:0.25})
    expect(next).toHaveLength(source.length)
    expect(next[0]).toMatchObject({id:'roads',name:'Roads',visible:false,opacity:0.25,style:{color:'#111111'}})
    expect(JSON.stringify(next[1])).toBe(JSON.stringify(source[1]))
    expect(next[1]).toBe(source[1])
    expect(JSON.stringify(source[0])).toBe(before)
    expect(next[0]).not.toBe(source[0])
  })

  it('normalizes opacity 1 to the omitted default and clears fieldStyle with null', () => {
    const source = layers()
    const cleared = applyLayerMetadataPatch(source, {layerId:'parks',opacity:1,fieldStyle:null})
    expect(cleared[1]).not.toHaveProperty('opacity')
    expect(cleared[1]!.style).not.toHaveProperty('fieldStyle')
    expect(cleared[1]!.style.fillOpacity).toBe(0.4)
    expect(cleared[0]).toBe(source[0])
  })

  it('reorders by absolute index without rewriting layer content', () => {
    const source = layers()
    const moved = applyLayerMetadataPatch(source, {layerId:'roads',index:1})
    expect(moved.map(layer => layer.id)).toEqual(['parks','roads'])
    expect(JSON.stringify(moved[0])).toBe(JSON.stringify(source[1]))
    expect(JSON.stringify(moved[1])).toBe(JSON.stringify(source[0]))
    expect(source.map(layer => layer.id)).toEqual(['roads','parks'])
    expect(() => applyLayerMetadataPatch(source, {layerId:'roads',index:2})).toThrow(/index/)
    expect(() => applyLayerMetadataPatch(source, {layerId:'missing',visible:false})).toThrow(/Layer not found/)
  })

  it('renames without touching the business ID', () => {
    const source = layers()
    const renamed = applyLayerMetadataPatch(source, {layerId:'roads',name:'主干道'})
    expect(renamed[0]).toMatchObject({id:'roads',name:'主干道'})
    expect(renamed[1]).toBe(source[1])
  })
})
