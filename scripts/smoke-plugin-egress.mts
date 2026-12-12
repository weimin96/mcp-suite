// Real Docker proof, using only random fixture-owned networks and containers.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {PrivateEgress,readEgressPolicy} from '../apps/control-plane/src/plugin-egress.js';
import {PrivateNetwork,OutboundNetwork} from '../apps/control-plane/src/plugin-private-network.js';
const owner=randomBytes(16).toString('hex'),app='mcp-egress-test-app-'+owner,target='mcp-egress-test-target-'+owner;
const label='io.mcp-suite.test.egress='+owner;
const docker=(args:string[])=>execFileSync('docker',args,{encoding:'utf8',timeout:30_000,stdio:['ignore','pipe','pipe']}).trim();
const command=async(_message:string,args:string[])=>docker(args);
const privateNet=new PrivateNetwork(command),outbound=new OutboundNetwork(command),egress=new PrivateEgress(command);
const check=()=>{};
try{
 const privateName=await privateNet.network(owner,check),outName=await outbound.ensure(owner,check);
 docker(['run','-d','--rm','--pull','never','--name',target,'--label',label,'--network',outName,'node:22-bookworm','node','-e','require("http").createServer((q,r)=>r.end("approved-fixture")).listen(8080,"0.0.0.0")']);
 docker(['run','-d','--rm','--pull','never','--name',app,'--label',label,'--network',privateName,'node:22-bookworm','node','-e','setInterval(()=>{},1000)']);
 const ip=docker(['inspect','--format','{{(index .NetworkSettings.Networks "'+outName+'").IPAddress}}',target]);
 assert.match(ip,/^\d+\.\d+\.\d+\.\d+$/);
 const policy=readEgressPolicy(JSON.stringify({'fixture.egress':[{listenPort:19090,targetIp:ip,targetPort:8080}]}));
 await egress.ensure(owner,1,policy.get('fixture.egress')!,check);
 const probe=(url:string)=>docker(['exec',app,'node','-e','fetch(process.argv[1],{signal:AbortSignal.timeout(1500)}).then(async r=>console.log(await r.text())).catch(()=>console.log("BLOCKED"))',url]);
 let result='';
 for(let i=0;i<15;i++){result=probe('http://mcp-egress:19090');if(result==='approved-fixture')break;await sleep(200);}
 assert.equal(result,'approved-fixture');
 assert.equal(probe('http://mcp-egress:19091'),'BLOCKED');
 assert.equal(probe('http://'+ip+':8080'),'BLOCKED');
 const relay=JSON.parse(docker(['inspect','--format','{{json .}}','mcp-egress-'+owner]));
 assert.equal(Object.keys(relay.HostConfig.PortBindings??{}).length,0);
 assert.deepEqual(Object.keys(relay.NetworkSettings.Networks).sort(),[privateName,outName].sort());
 assert.equal(relay.Config.User,'65534:65534');
 assert.equal(relay.HostConfig.ReadonlyRootfs,true);
 // Replace the allowed listener while the approved target is still alive.
 await egress.ensure(owner,2,[{listenPort:19091,targetIp:ip,targetPort:8080}],check);
 result='';
 for(let i=0;i<15;i++){result=probe('http://mcp-egress:19091');if(result==='approved-fixture')break;await sleep(200);}
 assert.equal(result,'approved-fixture');
 assert.equal(probe('http://mcp-egress:19090'),'BLOCKED');
 // Remove the test target before removing the owner-only outbound network.
 assert.equal(docker(['inspect','--format','{{index .Config.Labels "io.mcp-suite.test.egress"}}',target]),owner);
 docker(['rm','-f',target]);
 await egress.ensure(owner,3,[],check);
 assert.equal(probe('http://mcp-egress:19090'),'BLOCKED');
 assert.equal(docker(['ps','-aq','--filter','label=io.mcp-suite.egress.owner='+owner]),'');
 console.log('PASS real private-network TCP egress: approved fixed endpoint, rejected unapproved port and direct connection, no published ports, revoked route removed');
}finally{
 for(const container of [app,target])try{if(docker(['inspect','--format','{{index .Config.Labels "io.mcp-suite.test.egress"}}',container])===owner)docker(['rm','-f',container]);}catch{}
 try{await egress.stop(owner,check);}catch{}
 try{await privateNet.stop(owner,check);}catch{}
}
