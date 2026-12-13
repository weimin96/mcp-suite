import {legacyBridgeName} from './plugin-docker-guard.js';
import {Fault} from './model.js';
import type {DockerOperation} from './plugin-managed-resources.js';
const OWNER='io.mcp-suite.private.owner';
const REV='io.mcp-suite.private.revision';
const idPattern=/^[a-f0-9]{64}$/;
const ownerPattern=/^[a-f0-9]{32}$/;
const networkName=(owner:string)=>'mcp-private-'+owner;
const proxyName=(owner:string)=>'mcp-private-proxy-'+owner;
// Fixed target and port. No HTTP parsing, URL routing, CONNECT, credentials,
// host mounts, or Docker access. The application only joins the internal net.
const relay=`const net=require('node:net');const target=process.argv[1],port=Number(process.argv[2]);let active=0;
net.createServer({allowHalfOpen:false},client=>{
 if(active>=64){client.destroy();return;}active++;
 const upstream=net.connect({host:target,port});let closed=false;
 const close=()=>{if(closed)return;closed=true;active--;client.destroy();upstream.destroy();};
 client.setTimeout(120000,close);upstream.setTimeout(120000,close);
 client.on('error',close).on('close',close);upstream.on('error',close).on('close',close);
 client.pipe(upstream);upstream.pipe(client);
}).listen(8080,'0.0.0.0');`;
export class PrivateNetwork {
  constructor(private readonly command:DockerOperation){}
  private valid(owner:string){if(!ownerPattern.test(owner))throw new Fault(503,'私有网络归属无效');}
  async network(owner:string,check:()=>void){
    this.valid(owner);
    const name=networkName(owner);
    const existing=await this.command('无法读取私有网络',['network','ls','--quiet','--filter','name=^'+name+'$']);
    if(!existing){
      check();await this.command('无法创建隔离网络',['network','create','--internal','--driver','bridge','--opt','com.docker.network.bridge.gateway_mode_ipv4=isolated','--label',OWNER+'='+owner,name]);
    }
    const proof=await this.command('无法核对私有网络',['network','inspect','--format','{{.Driver}} {{.Internal}} {{index .Labels "'+OWNER+'"}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}} {{.EnableIPv6}}',name]);
    if(proof!=='bridge true '+owner+' isolated false')throw new Fault(503,'私有网络隔离校验失败');
    return name;
  }
  private async locate(owner:string){
    this.valid(owner);
    const id=await this.command('无法读取私有网络代理',['container','ls','--all','--quiet','--no-trunc','--filter','label='+OWNER+'='+owner]);
    if(!id)return;
    if(!idPattern.test(id))throw new Fault(503,'私有网络代理身份不唯一');
    const proof=await this.command('无法核对私有网络代理',['container','inspect','--format','{{index .Config.Labels "'+OWNER+'"}} {{index .Config.Labels "'+REV+'"}} {{.State.Running}} {{json .NetworkSettings.Networks}} {{json (index .NetworkSettings.Ports "8080/tcp")}}',id]);
    const match=/^(\S+) (\d+) (true|false) (\{.*\}) (.+)$/.exec(proof);
    if(!match||match[1]!==owner)throw new Fault(503,'私有网络代理归属校验失败');
    const networks=Object.keys(JSON.parse(match[4])).sort();
    const bindings=JSON.parse(match[5]);
    const binding=Array.isArray(bindings)&&bindings.length===1?bindings[0]:undefined;
    const port=binding?.HostIp==='127.0.0.1'&&/^\d{1,5}$/.test(binding.HostPort)?Number(binding.HostPort):0;
    return {id,revision:Number(match[2]),running:match[3]==='true',networks,port};
  }
  async removeProxy(owner:string,check:()=>void){
    const proxy=await this.locate(owner);if(!proxy)return;
    check();
    if(proxy.running)await this.command('无法停止私有网络代理',['container','stop','--timeout','3',proxy.id],undefined,8000);
    check();await this.command('无法移除私有网络代理',['container','rm',proxy.id]);
  }
  async stop(owner:string,check:()=>void){
    await this.removeProxy(owner,check);
    const network=networkName(owner);
    const present=await this.command('无法读取私有网络',['network','ls','--quiet','--filter','name=^'+network+'$']);
    if(present){
      const proof=await this.command('无法核对私有网络',['network','inspect','--format','{{index .Labels "'+OWNER+'"}}',network]);
      if(proof!==owner)throw new Fault(503,'私有网络归属校验失败');
      check();await this.command('无法移除私有网络',['network','rm',network]);
    }
  }
  async ensureProxy(owner:string,revision:number,port:number,check:()=>void){
    const network=networkName(owner);
    let found=await this.locate(owner);
    const correct=(p:NonNullable<typeof found>)=>p.revision===revision&&p.networks.join(',')===['bridge',network].sort().join(',');
    if(found&&!correct(found)){await this.removeProxy(owner,check);found=undefined;}
    if(!found){
      const image=await this.command('私有网络代理镜像尚未安装',['image','inspect','--format','{{.Id}}',process.env.MCP_CONTROL_PRIVATE_PROXY_IMAGE??'node:22-bookworm']);
      if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new Fault(503,'私有网络代理镜像无效');
      check();
      const id=await this.command('无法创建私有网络代理',['container','create','--name',proxyName(owner),'--label',OWNER+'='+owner,'--label',REV+'='+revision,'--network','bridge','--publish','127.0.0.1::8080/tcp','--pull','never','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges=true','--user','65534:65534','--memory','96m','--pids-limit','64','--log-driver','none','--entrypoint','node',image,'-e',relay,'mcp-plugin-'+owner,String(port)],undefined,15000);
      if(!idPattern.test(id))throw new Fault(503,'私有网络代理身份无效');
      check();await this.command('无法连接私有网络代理',['network','connect',network,id]);
      found=await this.locate(owner);
    }
    if(!found||!correct(found))throw new Fault(503,'私有网络代理连接异常');
    if(!found.running){check();await this.command('无法启动私有网络代理',['container','start',found.id],undefined,15000);}
    const ready=await this.locate(owner);
    if(!ready||!correct(ready)||!ready.running||ready.port<1||ready.port>65535)throw new Fault(503,'私有网络代理未就绪');
    return ready.port;
  }
}

// The outbound profile retains internet/host reachability, but no application
// shares Docker's default bridge with another plugin. Managed DB networks are
// already owner-specific and are handled by their resource driver.
const OUTBOUND_OWNER='io.mcp-suite.outbound.owner';
const outboundName=(owner:string)=>'mcp-outbound-'+owner;
export class OutboundNetwork {
  constructor(private readonly command:DockerOperation,private readonly legacy=false){}
  private name(owner:string){
    if(!ownerPattern.test(owner))throw new Fault(503,'插件出站网络归属无效');
    return outboundName(owner);
  }
  async ensure(owner:string,check:()=>void){
    const name=this.name(owner);
    const existing=await this.command('无法读取插件出站网络',['network','ls','--quiet','--filter','name=^'+name+'$']);
    if(!existing){
      check();await this.command('无法创建插件出站网络',['network','create','--driver','bridge','--label',OUTBOUND_OWNER+'='+owner,...(this.legacy?['--opt','com.docker.network.bridge.name='+legacyBridgeName(owner)]:[]),name]);
    }
    const proof=await this.command('无法核对插件出站网络',['network','inspect','--format','{{.Driver}} {{.Internal}} {{index .Labels "'+OUTBOUND_OWNER+'"}}',name]);
    if(proof!=='bridge false '+owner)throw new Fault(503,'插件出站网络归属校验失败');
    if(this.legacy){
      const bridge=await this.command('无法核对旧版 Docker 网桥',['network','inspect','--format','{{index .Options "com.docker.network.bridge.name"}} {{.EnableIPv6}}',name]);
      if(bridge!==legacyBridgeName(owner)+' false')throw new Fault(503,'旧版 Docker 网桥缺少隔离防护');
    }
    return name;
  }
  async remove(owner:string,check:()=>void){
    const name=this.name(owner);
    if(!await this.command('无法读取插件出站网络',['network','ls','--quiet','--filter','name=^'+name+'$']))return;
    const proof=await this.command('无法核对插件出站网络',['network','inspect','--format','{{.Driver}} {{.Internal}} {{index .Labels "'+OUTBOUND_OWNER+'"}}',name]);
    if(proof!=='bridge false '+owner)throw new Fault(503,'插件出站网络归属校验失败');
    check();await this.command('无法移除插件出站网络',['network','rm',name]);
  }
}
