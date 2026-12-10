import {describe,it,expect} from 'vitest'
import type {MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {SessionChannel} from './session-channel'

const make = (zoom=9):MapSessionSnapshot => ({version:1,view:{center:[10,20],zoom,rotation:0},layers:[]})
const tick = () => new Promise<void>(resolve => setTimeout(resolve,0))
function harness() {
  let map = make(), closed = false, restores = 0
  const packets:Record<string,unknown>[] = []
  const channel = new SessionChannel({
    snapshot:()=>structuredClone(map),view:()=>map.view,
    restore: s=>{ map = structuredClone(s ?? make()); restores++ },changed:()=>{},
  })
  channel.attach({send:p=>packets.push(p),close:()=>{closed=true}})
  const sync = (revision=0, snapshot:MapSessionSnapshot|null=null, durable=true, viewCommit=false, layerPatch=false,
    featurePatch=false) => {
    channel.receive({type:'session_sync', revision, snapshot, durable,
      ...(viewCommit?{viewCommit:true}:{}), ...(layerPatch?{layerPatch:true}:{}), ...(featurePatch?{featurePatch:true}:{})})
  }
  return {channel,packets,sync,set:(z:number)=>{map=make(z)},setScene:(scene:MapSessionSnapshot)=>{map=structuredClone(scene)},
    map:()=>map,zoom:()=>map.view.zoom,closed:()=>closed,restores:()=>restores}
}
describe('Viewer persistence channel',()=>{
  it('gates commands on hydration, serializes all edits, and never acknowledges before durable ACK',async()=>{
    const h=harness()
    await expect(h.channel.run(()=>1)).rejects.toThrow()
    h.sync()
    expect(h.packets).toEqual([{type:'session_hydrated',revision:0}])
    let finished=false
    const first=h.channel.mutate('mcp-first',()=>{h.set(13);return {zoom:13}},true).then(data=>{finished=true;return data})
    const next=h.channel.mutate('local-second',()=>h.set(14))
    await tick()
    expect(finished).toBe(false);expect(h.zoom()).toBe(13)
    expect(h.packets.at(-1)).toMatchObject({id:'mcp-first',baseRevision:0,snapshot:make(13),commandResult:{data:{zoom:13}}})
    h.channel.receive({type:'session_commit_result',id:'other',success:true,revision:8})
    await tick();expect(finished).toBe(false)
    h.channel.receive({type:'session_commit_result',id:'mcp-first',success:true,revision:1,canUndo:true})
    await expect(first).resolves.toEqual({zoom:13});await tick()
    expect(h.packets.at(-1)).toMatchObject({id:'local-second',baseRevision:1,snapshot:make(14)})
    expect(h.packets.at(-1)).not.toHaveProperty('commandResult')
    h.channel.receive({type:'session_commit_result',id:'local-second',success:true,revision:2})
    await next
    await h.channel.saveGesture()
    expect(h.packets).toHaveLength(3)
  })
  it('rolls back optimistic edits on rejection, fences queued edits and hydrates without feedback',async()=>{
    const h=harness();h.sync(4,make(10))
    const first=h.channel.mutate('local-1',()=>h.set(12))
    const firstCheck=expect(first).rejects.toThrow('conflict')
    const nextCheck=expect(h.channel.run(()=>h.set(13))).rejects.toThrow()
    await tick()
    h.channel.receive({type:'session_commit_result',id:'local-1',success:false,revision:7,error:'conflict'})
    await firstCheck;await nextCheck
    expect(h.zoom()).toBe(10);expect(h.channel.ready).toBe(false)
    h.sync(7,make(17));await h.channel.saveGesture()
    expect(h.zoom()).toBe(17)
    expect(h.packets.filter(p=>p.type==='session_commit')).toHaveLength(1)
  })
  it('never replays an uncertain commit after a disconnect or allows a stale success',async()=>{
    const h=harness();h.sync(3,make(7))
    const pending=h.channel.mutate('local-2',()=>h.set(11))
    const checked=expect(pending).rejects.toThrow()
    await tick();h.channel.disconnect();await checked
    expect(h.zoom()).toBe(7)
    h.channel.receive({type:'session_commit_result',id:'local-2',success:true,revision:4})
    expect(h.channel.ready).toBe(false)
    h.channel.attach({send:p=>h.packets.push(p),close:()=>{}});h.sync(4,make(11))
    await h.channel.saveGesture()
    expect(h.zoom()).toBe(11)
    expect(h.packets.filter(p=>p.type==='session_commit')).toHaveLength(1)
  })
  it('cannot submit a previously started local edit after a new projection is hydrated',async()=>{
    const h=harness();h.sync(3,make(7))
    let resolve!: () => void
    const gate=new Promise<void>(done=>{resolve=done})
    const pending=h.channel.mutate('local-3',async()=>{h.set(11);await gate})
    const checked=expect(pending).rejects.toThrow('会话已重新同步')
    await tick();h.sync(4,make(8));resolve();await checked
    expect(h.zoom()).toBe(8)
    expect(h.packets).toEqual([{type:'session_hydrated',revision:3},{type:'session_hydrated',revision:4}])
  })
  it('keeps undo blocked until canonical hydration; does not write an undo snapshot back',async()=>{
    const h=harness();h.sync(5,make(17))
    const action=h.channel.history('undo');await tick()
    const {id}=h.packets.at(-1)!
    expect(h.packets.at(-1)).toMatchObject({type:'session_history',direction:'undo',baseRevision:5})
    h.channel.receive({type:'session_commit_result',id,success:true,revision:6,syncRequired:true})
    await action;expect(h.channel.ready).toBe(false)
    h.sync(6,make(17));await h.channel.saveGesture();expect(h.packets).toHaveLength(3)
  })
  it('does not clear or persist an ephemeral scene on connect',async()=>{
    const h=harness();h.set(14);h.sync(0,null,false)
    await h.channel.mutate('test',()=>h.set(12))
    await h.channel.saveGesture()
    expect(h.zoom()).toBe(12);expect(h.restores()).toBe(0);expect(h.packets).toEqual([])
  })
  it('commits settled user pans/zoom once, but not the view from hydration',async()=>{
    const h=harness();h.sync(8,make(10));await h.channel.saveGesture()
    expect(h.packets).toHaveLength(1);h.set(15)
    const first=h.channel.saveGesture(),second=h.channel.saveGesture();await tick()
    const {id}=h.packets.at(-1)!
    h.channel.receive({type:'session_commit_result',id,success:true,revision:9})
    await Promise.all([first,second]);await h.channel.saveGesture()
    expect(h.packets).toHaveLength(2);expect(h.packets.at(-1)).toMatchObject({snapshot:make(15)})
  })
  it('uses the negotiated camera-only commit and keeps the legacy snapshot path without it',async()=>{
    const h=harness();h.sync(4,make(10),true,true);h.set(12)
    const saving=h.channel.saveGesture();await tick()
    const packet=h.packets.at(-1)!
    expect(packet).toMatchObject({type:'session_view_commit',baseRevision:4,view:make(12).view})
    expect(packet).not.toHaveProperty('snapshot')
    expect(JSON.stringify(packet)).not.toContain('layers')
    h.channel.receive({type:'session_commit_result',id:packet.id,success:true,revision:5})
    await saving
    expect(h.channel.mapRevision).toBe(5)
    await h.channel.saveGesture()
    expect(h.packets).toHaveLength(2)
    // MCP writes (including set_view) keep the original full-snapshot path.
    const mcp=h.channel.mutate('mcp-set-view',()=>h.set(13))
    await tick()
    expect(h.packets.at(-1)).toMatchObject({type:'session_commit',id:'mcp-set-view',baseRevision:5,snapshot:make(13)})
    h.channel.receive({type:'session_commit_result',id:'mcp-set-view',success:true,revision:6})
    await mcp

    const legacy=harness();legacy.sync(4,make(10));legacy.set(12)
    const pending=legacy.channel.saveGesture();await tick()
    expect(legacy.packets.at(-1)).toMatchObject({type:'session_commit',baseRevision:4,snapshot:make(12)})
    legacy.channel.receive({type:'session_commit_result',id:legacy.packets.at(-1)!.id,success:true,revision:5})
    await pending
  })
  it('rolls the camera back when a camera-only commit is rejected',async()=>{
    const h=harness();h.sync(4,make(10),true,true);h.set(12)
    const saving=h.channel.saveGesture();await tick()
    const {id}=h.packets.at(-1)!
    h.channel.receive({type:'session_commit_result',id,success:false,revision:5,error:'conflict'})
    await expect(saving).rejects.toThrow('conflict')
    expect(h.zoom()).toBe(10);expect(h.channel.ready).toBe(false)
  })
  it('commits a metadata patch without a document and merges the authoritative layer summaries',async()=>{
    const scene=make(10)
    scene.layers=[{id:'a',name:'A',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[]}},
      {id:'b',name:'B',type:'polygon',visible:false,opacity:0.5,style:{},data:{type:'FeatureCollection',features:[]}}]
    const h=harness();h.sync(4,scene,true,true,true)
    const local=structuredClone(scene)
    local.layers[0]={...local.layers[0]!,visible:false,opacity:0.4}
    const pending=h.channel.mutateLayerMetadata('local-patch',{layerId:'a',visible:false,opacity:0.4},()=>h.setScene(local))
    await tick()
    const packet=h.packets.at(-1)!
    expect(packet).toMatchObject({type:'session_layer_patch',id:'local-patch',baseRevision:4,
      patch:{layerId:'a',visible:false,opacity:0.4}})
    expect(packet).not.toHaveProperty('snapshot')
    expect(JSON.stringify(packet)).not.toContain('layers')
    expect(JSON.stringify(packet)).not.toContain('features')
    h.channel.receive({type:'session_commit_result',id:packet.id,success:true,revision:5,canUndo:true,
      layers:[{id:'a',name:'A',type:'geojson',visible:false,index:0,opacity:0.4},
        {id:'b',name:'B',type:'polygon',visible:false,index:1,opacity:0.5}]})
    await pending
    expect(h.channel.mapRevision).toBe(5)
    // Prove the canonical document, not just the optimistic scene, received the patch.
    const stale=h.channel.mutateLayerMetadata('local-stale',{layerId:'a',visible:true},()=>h.setScene(scene))
    const checked=expect(stale).rejects.toThrow('conflict')
    await tick()
    const stalePacket=h.packets.at(-1)!
    expect(stalePacket).toMatchObject({type:'session_layer_patch',baseRevision:5})
    h.channel.receive({type:'session_commit_result',id:stalePacket.id,success:false,revision:5,error:'conflict'})
    await checked
    expect(h.map().layers[0]).toMatchObject({visible:false,opacity:0.4})
    expect(h.map().layers[1]).toMatchObject({visible:false,opacity:0.5})
    expect(h.channel.ready).toBe(false)
  })
  it('falls back to the full snapshot when layerPatch was not advertised and stays silent in transient mode',async()=>{
    const h=harness();h.sync(4,make(10),true,true,false)
    const pending=h.channel.mutateLayerMetadata('local-patch',{layerId:'a',visible:false},()=>h.set(12))
    await tick()
    expect(h.packets.at(-1)).toMatchObject({type:'session_commit',id:'local-patch',baseRevision:4,snapshot:make(12)})
    h.channel.receive({type:'session_commit_result',id:'local-patch',success:true,revision:5})
    await pending

    const transient=harness();transient.sync(0,null,false,false,true)
    await transient.channel.mutateLayerMetadata('local-patch',{layerId:'a',visible:false},()=>transient.set(12))
    expect(transient.packets).toEqual([])
  })
  it('sends the command result with an MCP-driven patch and applies it without a summary',async()=>{
    const scene=make(10)
    scene.layers=[{id:'a',name:'A',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[]}}]
    const h=harness();h.sync(2,scene,true,false,true)
    const local=structuredClone(scene);local.layers[0]={...local.layers[0]!,opacity:0.2}
    const pending=h.channel.mutateLayerMetadata('mcp-op',{layerId:'a',opacity:0.2},()=>h.setScene(local),true)
    await tick()
    const packet=h.packets.at(-1)!
    expect(packet).toMatchObject({type:'session_layer_patch',id:'mcp-op',baseRevision:2,
      commandResult:{data:undefined}})
    h.channel.receive({type:'session_commit_result',id:'mcp-op',success:true,revision:3})
    await pending
    const stale=h.channel.mutateLayerMetadata('local-stale',{layerId:'a',visible:false},()=>h.setScene(scene))
    const checked=expect(stale).rejects.toThrow('conflict')
    await tick()
    h.channel.receive({type:'session_commit_result',id:'local-stale',success:false,revision:3,error:'conflict'})
    await checked
    expect(h.map().layers[0]).toMatchObject({opacity:0.2})
  })
  it('commits a feature patch instead of the document and replays it onto the canonical scene',async()=>{
    const scene=make(10)
    scene.layers=[{id:'a',name:'A',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[
      {type:'Feature',id:1,geometry:{type:'Point',coordinates:[114,22]},properties:{city:'深圳'}}]}}]
    const h=harness();h.sync(3,scene,true,false,false,true)
    const local=structuredClone(scene)
    local.layers[0]={...local.layers[0]!,
      data:{type:'FeatureCollection',features:[{...local.layers[0]!.data.features[0]!,properties:{city:'深圳市'}}]}}
    const patch={op:'properties' as const, layerId:'a', featureId:1,
      expectedRevision:'11111111-2222-4333-8444-555555555555', properties:{city:'深圳市'}}
    const pending=h.channel.mutateFeaturePatch('local-fp',()=>h.setScene(local),()=>patch)
    await tick()
    const packet=h.packets.at(-1)!
    expect(packet).toMatchObject({type:'session_feature_patch',id:'local-fp',baseRevision:3,patch})
    expect(packet).not.toHaveProperty('snapshot')
    expect(JSON.stringify(packet)).not.toContain('FeatureCollection')
    h.channel.receive({type:'session_commit_result',id:'local-fp',success:true,revision:4,canUndo:true})
    await pending
    expect(h.channel.mapRevision).toBe(4)
    // A rejected follow-up restores the canonical document, which received the patch.
    const stale=h.channel.mutateFeaturePatch('local-stale',()=>h.setScene(scene),()=>patch)
    const checked=expect(stale).rejects.toThrow('conflict')
    await tick()
    h.channel.receive({type:'session_commit_result',id:'local-stale',success:false,revision:4,error:'conflict'})
    await checked
    expect(h.map().layers[0]!.data.features[0]!.properties).toEqual({city:'深圳市'})
    expect(h.channel.ready).toBe(false)
  })
  it('falls back to the full snapshot without featurePatch and stays silent in transient mode',async()=>{
    const h=harness();h.sync(4,make(10),true,true,true,false)
    const pending=h.channel.mutateFeaturePatch('local-fp',()=>h.set(12),()=>undefined)
    await tick()
    expect(h.packets.at(-1)).toMatchObject({type:'session_commit',id:'local-fp',baseRevision:4,snapshot:make(12)})
    h.channel.receive({type:'session_commit_result',id:'local-fp',success:true,revision:5})
    await pending

    const transient=harness();transient.sync(0,null,false,false,false,true)
    await transient.channel.mutateFeaturePatch('local-fp',()=>transient.set(12),()=>({
      op:'delete',layerId:'a',featureId:1,expectedRevision:'11111111-2222-4333-8444-555555555555'}))
    expect(transient.packets).toEqual([])
  })
})
