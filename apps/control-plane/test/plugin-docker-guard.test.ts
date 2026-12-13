import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PluginDockerDriver} from '../src/plugin-docker.js';
import {checkLegacyLoopbackGuard,legacyBridgeName} from '../src/plugin-docker-guard.js';
import {OutboundNetwork} from '../src/plugin-private-network.js';

test('Docker legacy version requires live daemon-bound proof; modern engine does not',async()=>{
  let version='20.10.7',checks=0,allowed=false;
  const driver=new PluginDockerDriver('unix:///fixture.sock',async()=> 'fixture-daemon '+version,undefined,false,async id=>{
    checks++;assert.equal(id,'fixture-daemon');
    if(!allowed)throw Error('guard absent');
  });
  await assert.rejects(driver.daemon(),/guard absent/);
  allowed=true;assert.equal(await driver.daemon(),'fixture-daemon');
  version='20.9.9';await assert.rejects(driver.daemon(),/20.10/);
  version='28.0.0';assert.equal(await driver.daemon(),'fixture-daemon');
  assert.equal(checks,2);
});
test('guard socket rejects missing, mismatched and incomplete proof',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-guard-'));
  const path=join(dir,'proof.sock');
  let proof='mcp-suite-legacy-guard-v1 daemon-a\n';
  const server=createServer(socket=>socket.end(proof));
  try{
    await assert.rejects(checkLegacyLoopbackGuard('daemon-a',path),/防护/);
    await new Promise<void>(resolve=>server.listen(path,resolve));
    await checkLegacyLoopbackGuard('daemon-a',path);
    await assert.rejects(checkLegacyLoopbackGuard('daemon-b',path),/防护/);
    proof='';await assert.rejects(checkLegacyLoopbackGuard('daemon-a',path),/防护/);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
});
test('legacy outbound bridge must match dedicated firewall prefix and disable IPv6',async()=>{
  const owner='ab'.repeat(16);let bridge='unprotected false';let args:string[]=[];
  const network=new OutboundNetwork(async(_message,cmd)=>{
    if(cmd[1]==='ls')return '';
    if(cmd[1]==='create'){args=cmd;return 'fixture';}
    if(cmd[3].includes('.Options'))return bridge;
    return 'bridge false '+owner;
  },true);
  await assert.rejects(network.ensure(owner,()=>{}),/隔离防护/);
  assert.ok(args.includes('com.docker.network.bridge.name='+legacyBridgeName(owner)));
  bridge=legacyBridgeName(owner)+' true';await assert.rejects(network.ensure(owner,()=>{}),/隔离防护/);
  bridge=legacyBridgeName(owner)+' false';assert.equal(await network.ensure(owner,()=>{}),'mcp-outbound-'+owner);
});
