import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {test} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {PluginRuntimeController,pluginRuntimeOptions} from '../src/plugin-runtime.js';

test('Docker Desktop is opt-in for independent Runner, never an arbitrary upstream host',()=>{
  for (const value of ['true','', 'host.docker.internal','2']) {
    assert.throws(()=>pluginRuntimeOptions({MCP_CONTROL_DOCKER_DESKTOP:value}),/DOCKER_DESKTOP/);
  }
  for (const extra of [{},{MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1'},{MCP_CONTROL_RUNNER_SOCKET:'/tmp/example.sock'}]){
    assert.throws(()=>pluginRuntimeOptions({...extra,MCP_CONTROL_DOCKER_DESKTOP:'1'}),/独立 Runner/);
  }
  assert.equal(pluginRuntimeOptions({MCP_CONTROL_DOCKER_DESKTOP:'0'}).docker,undefined);
});

test('Unix Runner target uses only a validated port; fixed host for MCP, app and health, no remote rewriting or following redirects',async t=>{
  const root=mkdtempSync('/tmp/mcp-desktop-'),socket=join(root,'runner.sock');
  const store=new Store(join(root,'test.sqlite'));
  let port:unknown=36172;
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const {method}=JSON.parse(body);
    const result=method==='daemon'?'fixture-daemon':method==='apply'?port:null;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ok:true,result}));
  });
  server.listen(socket);
  await once(server,'listening');
  const probes:string[]=[];
  t.mock.method(globalThis,'fetch',async(url:string,options:RequestInit)=>{
    assert.equal(options.redirect,'manual');
    probes.push(String(url));
    return new Response(null,{status:302,headers:{location:'https://untrusted.invalid/'}});
  });
  try {
    await store.init();
    const id='fixture.desktop',remote='fixture.remote';
    store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp','app'],
      runtime:{kind:'container',image:'fixture:1',port:8080,mcpPath:'/api/mcp',appPath:'/viewer',healthPath:'/health'}}));
    store.setPluginDesiredState(id,'enabled');
    for(const [flag,host] of [[undefined,'127.0.0.1'],['0','127.0.0.1'],['1','host.docker.internal']] as const){
      const options=pluginRuntimeOptions({MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_DOCKER_DESKTOP:flag});
      const controller=new PluginRuntimeController(store,{...options,retryDelaysMs:[]});
      try{
        controller.start();
        const state=await controller.recover(id);
        assert.equal(state.observedState,'error');
        assert.match(state.lastError!,/HTTP 302/);
        assert.deepEqual(probes.splice(0),['http://'+host+':36172/health']);
        assert.throws(()=>controller.resolveCurrent(id),{status:503});
      }finally{await controller.close();}
    }
    const options=pluginRuntimeOptions({MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_DOCKER_DESKTOP:'1'});
    const targets:string[]=[];
    const controller=new PluginRuntimeController(store,{...options,retryDelaysMs:[],healthProbe:async(url,target)=>{
      targets.push(url,target.mcpUrl!,target.appUrl!);
      throw Error('do not initialize fixture');
    }});
    try{
      controller.start();await controller.recover(id);
      assert.deepEqual(targets.splice(0),['/health','/api/mcp','/viewer'].map(path=>'http://host.docker.internal:36172'+path));
      for(port of [0,-1,65536,3.5,'1234@untrusted.invalid','36172',null]) {
        const state=await controller.recover(id);
        assert.match(state.lastError!,/回环端口/);
        assert.deepEqual(targets,[]);
      }
      store.registerPlugin(validatePluginManifest({schemaVersion:1,id:remote,version:'1.0.0',capabilities:['mcp','app'],
        runtime:{kind:'remote',url:'https://direct.invalid/mcp',appUrl:'https://direct.invalid/app',healthUrl:'https://direct.invalid/check'}}));
      store.setPluginDesiredState(remote,'enabled');
      await controller.recover(remote);
      assert.deepEqual(targets,['https://direct.invalid/check','https://direct.invalid/mcp','https://direct.invalid/app']);
    }finally{await controller.close();}
  } finally {
    server.closeAllConnections();server.close();await once(server,'close');
    await store.close();rmSync(root,{recursive:true,force:true});
  }
});
