import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { ManagedViewerAccess } from '../dist/viewer-access.js'
import { ControlError } from '@mcp-suite/control-client'
const g = {spaceId:'a', keyId:'b'}
test('admissions coalesce only while in flight, grants stay isolated, live sockets track revocation', async t => {
  let active=true, calls=0
  const access = new ManagedViewerAccess(async id => { ++calls; await delay(2); return id === 'b' ? active : true }, {recheckMs:25,maxUnverifiedMs:250})
  t.after(()=>access.close())
  const a = access.issue('s',g), b = access.issue('s2',{spaceId:'a',keyId:'c'})
  assert.equal(await access.allows('s2',a),false)
  assert.deepEqual(await Promise.all([access.allows('s',a),access.allows('s',a)]),[true,true])
  assert.equal(calls,1)
  assert.equal(await access.allows('s',a),true); assert.equal(calls,2)
  assert.equal(access.admit('s',a),true)
  const event = new EventEmitter()
  const ra = once(event,'closed',{signal:AbortSignal.timeout(1500)})
  let closedB=false
  access.watch('s',a,()=>event.emit('closed'))
  const removeB=access.watch('s2',b,()=>{closedB=true})
  active=false
  await Promise.race([ra,delay(1000).then(()=>{throw Error('live revalidation timed out')})])
  assert.equal(closedB,false); removeB()
  assert.equal(await access.allows('s',a),false)
})
test('authority outage fails new admissions, live grants expire on bounded grace, old authority never polls', async t => {
  let calls=0
  const access=new ManagedViewerAccess(async()=>{calls++;throw Error('offline')},{recheckMs:20,maxUnverifiedMs:80,ticketTtlMs:1000})
  t.after(()=>access.close())
  const modern=access.issue('s',g), old=access.issue('legacy',{spaceId:'legacy-space'})
  await assert.rejects(access.allows('s',modern),/offline/)
  assert.equal(await access.allows('legacy',old),true)
  let closed=false, oldClosed=false
  access.watch('s',modern,()=>{closed=true})
  access.watch('legacy',old,()=>{oldClosed=true})
  await delay(250); assert.equal(closed,true); assert.equal(oldClosed,false)
  const previous=calls
  await delay(1000); assert.equal(oldClosed,true); assert.equal(await access.allows('legacy',old),false)
  assert.equal(calls,previous)
})
test('a rejected Runtime identity is an authority fault, not a user revocation', async t => {
  let identity = 'ok'
  const access = new ManagedViewerAccess(async () => {
    if (identity === 'rejected') throw new ControlError(401, 'MCP runtime credential rejected', 'runtime-credential')
    return identity !== 'revoked'
  }, {recheckMs:20, maxUnverifiedMs:120})
  t.after(()=>access.close())
  const ticket = access.issue('s', g)
  assert.equal(await access.allows('s', ticket), true)
  let closed = false
  access.watch('s', ticket, () => { closed = true })
  identity = 'rejected'
  await assert.rejects(access.allows('s2', access.issue('s2', g)),
    error => error instanceof ControlError && error.kind === 'runtime-credential')
  await delay(60)
  assert.equal(closed, false, 'an adapter fault must not be reported as an immediate revocation')
  for (let i = 0; i < 100 && !closed; i++) await delay(20)
  assert.equal(closed, true, 'a live grant expires at the bounded fault grace')
  identity = 'revoked'
  assert.equal(await access.allows('s3', access.issue('s3', g)), false)
})
