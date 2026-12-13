import {test} from 'node:test';
import assert from 'node:assert/strict';

type Snapshot={manifest:{id:string};owner:string;configRevision:number};
type Call=[path:string,method:string,body:unknown,signal:AbortSignal,headers?:Record<string,string>];
type Read={signal:AbortSignal;active():boolean;finish():void};
type Detail={
  controller:AbortController;
  grantTargets:Map<string,Snapshot>;
  api:{
    config(signal?:AbortSignal):Promise<unknown>;configure(values:object):Promise<unknown>;
    grant(target:Snapshot,body:object):Promise<unknown>;
    changeState(state:string):Promise<unknown>;restart():Promise<unknown>;unregister():Promise<unknown>;
    bind(kind:string,body:object):Promise<unknown>;rotate(kind:string):Promise<unknown>;
    switchVersion(version:string,automatic:boolean):Promise<unknown>;shadow(version:string):Promise<unknown>;
  };
};
type Session={
  records:Snapshot[];close():void;active(detail?:Detail):boolean;
  read(key:string,detail?:Detail):Read;select(record:Snapshot,fields?:{showConflict?():void}):Detail;
  transaction<T>(detail:Detail,task:()=>Promise<T>):Promise<T|undefined>;
};
const {pluginSession}=await import(new URL('../frontend/src/features/plugins/state.ts',import.meta.url).href) as {
  pluginSession(send:(...args:Call)=>Promise<unknown>,parts:object):Session;
};
const plugin=(id='source',letter='a'):Snapshot=>({manifest:{id},owner:letter.repeat(32),configRevision:7});

test('admin writes use the edit snapshot, not the revision from a list refresh',async()=>{
  const source=plugin(),target=plugin('target','b');
  const calls:Call[]=[];
  const session=pluginSession(async(...args)=>{calls.push(args);return plugin();},{});
  session.records=[source,target];
  const detail=session.select(source);
  session.records=[plugin('source','c'),plugin('target','d')];
  source.configRevision++;
  const {api}=detail;
  await api.configure({label:'test'});
  await api.changeState('disabled');
  await api.restart();
  await api.bind('postgres',{});
  await api.rotate('postgres');
  await api.switchVersion('1.0.0',true);
  await api.switchVersion('1.0.0',false);
  await api.shadow('1.0.0');
  await api.grant(detail.grantTargets.get('target')!,{mode:'workload',tools:['echo']});
  await api.unregister();
  assert.equal(calls.length,10,'no implicit read before a write');
  for(const [,method,,,headers] of calls){
    assert.notEqual(method,'GET');
    assert.equal(headers?.['If-Match'],'"'+plugin().owner+':7"');
  }
  const grant=calls.find(([url])=>url.endsWith('/plugin-call-grants'))!;
  assert.equal(grant[4]?.['If-Match-Target'],'"'+target.owner+':7"');
  assert.deepEqual(grant[2],{mode:'workload',tools:['echo'],sourceId:'source',targetId:'target'});
  session.close();
});

test('stale registration details fail closed on replacement, missing precondition or config edit',async()=>{
  for(const result of [plugin('source','b'),{...plugin(),configRevision:8},{}]){
    let conflicts=0,calls=0;
    const session=pluginSession(async()=>{calls++;return result;},{});
    const detail=session.select(plugin(),{showConflict(){conflicts++;}});
    await assert.rejects(session.transaction(detail,()=>detail.api.config()),{status:412});
    assert.equal(conflicts,1);
    assert.equal(session.active(detail),false);
    assert.throws(()=>detail.api.configure({}),{name:'AbortError'});
    assert.equal(calls,1);
    session.close();
  }
  const session=pluginSession(async()=>{throw Object.assign(Error(),{status:428});},{});
  const detail=session.select(plugin());
  await assert.rejects(session.transaction(detail,()=>detail.api.restart()),{status:428});
  assert.equal(session.active(detail),false);
  session.close();
});

test('selection changes cancel reads and keep writes mutually exclusive across A → B → A',async()=>{
  const calls:Call[]=[];
  const session=pluginSession(async(...args)=>{calls.push(args);return plugin();},{});
  const a=session.select(plugin());
  const first=session.read('configuration',a);
  await a.api.config(first.signal);
  const fresh=session.read('configuration',a);
  await a.api.config(fresh.signal);
  first.finish();
  assert.equal(calls[0][3].aborted,true);
  assert.equal(fresh.active(),true);
  let reject!:(reason:Error)=>void;
  const gate=new Promise<void>((_,fail)=>{reject=fail;});
  const action=session.transaction(a,()=>gate);
  const b=session.select(plugin('other','b'));
  assert.equal(calls[1][3].aborted,true);
  assert.equal(fresh.active(),false);
  assert.equal(await session.transaction(b,async()=>1),1);
  const next=session.select(plugin());
  await assert.rejects(session.transaction(next,async()=>2),/正在执行/);
  reject(Object.assign(Error('late conflict'),{status:412}));
  await assert.rejects(action,{status:412});
  assert.equal(session.active(next),true,'a late error must not freeze a newer view');
  assert.equal(await session.transaction(next,async()=>3),3);
  session.close();
  await assert.rejects(next.api.config(),{name:'AbortError'});
  assert.equal(calls.length,2);
});
