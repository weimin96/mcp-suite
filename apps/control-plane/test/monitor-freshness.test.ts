import {test} from 'node:test';
import assert from 'node:assert/strict';

type Read={signal:AbortSignal;active():boolean;finish():void};
const {latestRead}=await import(new URL('../frontend/src/features/plugins/latest-read.ts',import.meta.url).href) as {
  latestRead(scope:{read?:AbortController},isVisible?:()=>boolean):Read;
};

test('monitor refresh ignores a stale response that resolves after a newer read',()=>{
  const scope:{read?:AbortController}={};
  let visible=true;
  const first=latestRead(scope,()=>visible);
  const second=latestRead(scope,()=>visible);
  assert.equal(first.signal.aborted,true);
  assert.equal(second.signal.aborted,false);
  assert.equal(first.active(),false);
  assert.equal(second.active(),true);
  // Request #2 returns count 20, then the superseded request #1 returns count 10.
  const rendered:string[]=[];
  for(const [read,value] of [[second,'20'],[first,'10']] as const)if(read.active())rendered.push(value);
  assert.deepEqual(rendered,['20']);
  first.finish();
  assert.equal(second.active(),true,'stale cleanup must not release the newer read');
  second.finish();
  assert.equal(scope.read,undefined);
  assert.equal(second.active(),false);
});

test('leaving the monitor view invalidates its in-flight read',()=>{
  const scope:{read?:AbortController}={};
  let visible=true;
  const read=latestRead(scope,()=>visible);
  visible=false;
  assert.equal(read.active(),false);
  read.finish();
  assert.equal(scope.read,undefined);
});
