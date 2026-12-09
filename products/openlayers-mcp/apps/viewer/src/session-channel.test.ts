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
  const sync = (revision=0, snapshot:MapSessionSnapshot|null=null, durable=true) => {
    channel.receive({type:'session_sync', revision, snapshot, durable})
  }
  return {channel,packets,sync,set:(z:number)=>{map=make(z)},zoom:()=>map.view.zoom,closed:()=>closed,restores:()=>restores}
}
describe('Viewer persistence channel',()=>{
  it('gates commands on hydration, serializes all edits, and never acknowledges before durable ACK',async()=>{
    const h=harness()
    await expect(h.channel.run(()=>1)).rejects.toThrow()
    h.sync()
    expect(h.packets).toEqual([{type:'session_hydrated',revision:0}])
    let finished=false
    const first=h.channel.run(async()=>{h.set(13);await h.channel.persist('mcp-first');finished=true})
    const next=h.channel.run(async()=>{h.set(14);await h.channel.persist('local-second')})
    await tick()
    expect(finished).toBe(false);expect(h.zoom()).toBe(13)
    expect(h.packets.at(-1)).toMatchObject({id:'mcp-first',baseRevision:0,snapshot:make(13)})
    h.channel.receive({type:'session_commit_result',id:'other',success:true,revision:8})
    await tick();expect(finished).toBe(false)
    h.channel.receive({type:'session_commit_result',id:'mcp-first',success:true,revision:1,canUndo:true})
    await first;await tick()
    expect(h.packets.at(-1)).toMatchObject({id:'local-second',baseRevision:1,snapshot:make(14)})
    h.channel.receive({type:'session_commit_result',id:'local-second',success:true,revision:2})
    await next
    await h.channel.saveGesture()
    expect(h.packets).toHaveLength(3)
  })
  it('rolls back optimistic edits on rejection, fences queued edits and hydrates without feedback',async()=>{
    const h=harness();h.sync(4,make(10))
    const first=h.channel.run(async()=>{h.set(12);await h.channel.persist('local-1')})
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
    const pending=h.channel.run(async()=>{h.set(11);await h.channel.persist('local-2')})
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
    await h.channel.run(async()=>{h.set(12);await h.channel.persist('test')})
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
})
