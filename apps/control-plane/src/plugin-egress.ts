import {isIPv4} from 'node:net';
import {createHash} from 'node:crypto';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {OutboundNetwork} from './plugin-private-network.js';
import type {DockerOperation} from './plugin-managed-resources.js';

export type EgressRoute={listenPort:number;targetIp:string;targetPort:number};
export type EgressPolicy=ReadonlyMap<string,readonly EgressRoute[]>;
export function readEgressPolicy(raw:string|undefined):EgressPolicy{
  if(!raw)return new Map();
  let value:unknown;try{value=JSON.parse(raw);}catch{throw Error('MCP_CONTROL_PRIVATE_EGRESS 必须是 JSON 对象');}
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>256)throw Error('私有网络出口配置无效');
  const result=new Map<string,EgressRoute[]>();
  for(const [id,routes] of Object.entries(value)){
    if(!isPluginId(id)||!Array.isArray(routes)||routes.length>16)throw Error('私有网络出口插件或数量无效');
    const ports=new Set<number>();
    const parsed=routes.map(r=>{
      if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!=='listenPort,targetIp,targetPort')throw Error('出口必须包含 listenPort、targetIp、targetPort');
      const {listenPort,targetIp,targetPort}=r;
      if(!Number.isInteger(listenPort)||listenPort<1024||listenPort>65535||ports.has(listenPort)||!Number.isInteger(targetPort)||targetPort<1||targetPort>65535||typeof targetIp!=='string'||!isIPv4(targetIp))throw Error('出口端口或 IPv4 地址无效');
      // No DNS, wildcard, loopback, link-local, multicast or broadcast target.
      const [a,b]=targetIp.split('.').map(Number);
      if(a===0||a===127||a>=224||a===169&&b===254)throw Error('不允许保留地址作为出口目标');
      ports.add(listenPort);return {listenPort,targetIp,targetPort};
    });
    result.set(id,parsed.sort((a,b)=>a.listenPort-b.listenPort));
  }
  return result;
}
const OWNER='io.mcp-suite.egress.owner',PROOF='io.mcp-suite.egress.policy';
const name=(owner:string)=>'mcp-egress-'+owner;
// This is a fixed TCP relay, not HTTP CONNECT or a SOCKS proxy. An untrusted
// plugin cannot choose the target from its request or add new listeners.
const relay=`const net=require('node:net');const routes=JSON.parse(process.argv[1]);let active=0;
for(const route of routes){net.createServer({allowHalfOpen:false},client=>{
 if(active>=64){client.destroy();return;}active++;
 const peer=net.connect({host:route.targetIp,port:route.targetPort,family:4});let ended=false;
 const end=()=>{if(ended)return;ended=true;active--;client.destroy();peer.destroy();};
 client.setTimeout(120000,end);peer.setTimeout(120000,end);
 client.on('error',end).on('close',end);peer.on('error',end).on('close',end);
 client.pipe(peer);peer.pipe(client);
}).listen(route.listenPort,'0.0.0.0');}`;
export class PrivateEgress {
  constructor(private readonly command:DockerOperation){}
  private valid(owner:string){if(!/^[a-f0-9]{32}$/.test(owner))throw new Fault(503,'出口实例归属无效');}
  private async locate(owner:string){
    this.valid(owner);
    const id=await this.command('无法读取出口代理',['container','ls','--all','--quiet','--no-trunc','--filter','label='+OWNER+'='+owner]);
    if(!id)return undefined;
    if(!/^[a-f0-9]{64}$/.test(id))throw new Fault(503,'出口代理身份不唯一');
    const raw=await this.command('无法核对出口代理',['container','inspect','--format','{{json .}}',id]);
    const r=JSON.parse(raw);
    if(r.Config?.Labels?.[OWNER]!==owner||typeof r.State?.Running!=='boolean')throw new Fault(503,'出口代理归属无效');
    return {id,running:r.State.Running as boolean,proof:String(r.Config.Labels[PROOF]),networks:Object.keys(r.NetworkSettings?.Networks??{}).sort(),published:Object.keys(r.HostConfig?.PortBindings??{}).length};
  }
  async stop(owner:string,check:()=>void){
    const found=await this.locate(owner);
    if(found){
      if(found.running){check();await this.command('无法停止出口代理',['container','stop','--timeout','3',found.id],undefined,8000);}
      check();await this.command('无法移除出口代理',['container','rm',found.id]);
    }
    // Also recover a bridge created by an interrupted first attempt.
    await new OutboundNetwork(this.command).remove(owner,check);
  }
  async ensure(owner:string,revision:number,routes:readonly EgressRoute[],check:()=>void){
    this.valid(owner);
    if(!routes.length){await this.stop(owner,check);return;}
    const privateNet='mcp-private-'+owner;
    const outbound=await new OutboundNetwork(this.command).ensure(owner,check);
    const policy=JSON.stringify(routes),proof=createHash('sha256').update(revision+':'+policy).digest('hex');
    let found=await this.locate(owner);
    const matches=(r:NonNullable<typeof found>)=>r.proof===proof&&r.published===0&&r.networks.join(',')===[privateNet,outbound].sort().join(',');
    if(found&&!matches(found)){
      if(found.running){check();await this.command('无法停止旧出口代理',['container','stop','--timeout','3',found.id],undefined,8000);}
      check();await this.command('无法移除旧出口代理',['container','rm',found.id]);found=undefined;
    }
    if(!found){
      const image=await this.command('出口代理镜像尚未安装',['image','inspect','--format','{{.Id}}',process.env.MCP_CONTROL_PRIVATE_PROXY_IMAGE??'node:22-bookworm']);
      if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new Fault(503,'出口代理镜像无效');
      check();
      const id=await this.command('无法创建出口代理',['container','create','--name',name(owner),'--label',OWNER+'='+owner,'--label',PROOF+'='+proof,'--network',outbound,'--pull','never','--restart','no','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges=true','--user','65534:65534','--memory','96m','--pids-limit','64','--log-driver','none','--entrypoint','node',image,'-e',relay,policy],undefined,15000);
      if(!/^[a-f0-9]{64}$/.test(id))throw new Fault(503,'出口代理身份无效');
      check();await this.command('无法接入私有网络',['network','connect','--alias','mcp-egress',privateNet,id]);
      found=await this.locate(owner);
    }
    if(!found||!matches(found))throw new Fault(503,'出口代理网络校验失败');
    if(!found.running){check();await this.command('无法启动出口代理',['container','start',found.id],undefined,15000);}
    const ready=await this.locate(owner);
    if(!ready||!ready.running||!matches(ready))throw new Fault(503,'出口代理未就绪');
    check();
  }
}
