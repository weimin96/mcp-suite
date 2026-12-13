import {randomBytes,createHash} from 'node:crypto';
import {legacyBridgeName} from './plugin-docker-guard.js';
import {Fault} from './model.js';
import type {ResourceKind} from './plugin-resource-address.js';

export type ManagedResource={kind:ResourceKind;password:string};
export type ManagedImages={postgres:string;redis:string};
export type DockerOperation=(message:string,args:string[],input?:string,timeout?:number)=>Promise<string>;
const LABEL='io.mcp-suite.resource.owner';
const KIND='io.mcp-suite.resource.kind';
const CREDENTIAL='io.mcp-suite.resource.credential';
const name=(owner:string,kind:ResourceKind)=>'mcp-resource-'+owner+'-'+kind;
export const managedNetwork=(owner:string)=>'mcp-resource-'+owner;
const idPattern=/^[a-f0-9]{64}$/;
const ownerPattern=/^[a-f0-9]{32}$/;
const secretPattern=/^[a-f0-9]{64}$/;

export class PluginManagedResources {
  constructor(private readonly command:DockerOperation,private readonly images:ManagedImages,private readonly legacy=false){}
  private async network(owner:string,check:()=>void){
    if(!ownerPattern.test(owner))throw new Fault(503,'托管资源归属无效');
    const network=managedNetwork(owner);
    const ids=await this.command('无法读取资源网络',['network','ls','--quiet','--no-trunc','--filter','name=^'+network+'$']);
    if(!ids){
      check();await this.command('无法创建资源网络',['network','create','--driver','bridge','--label',LABEL+'='+owner,...(this.legacy?['--opt','com.docker.network.bridge.name='+legacyBridgeName(owner,true)]:[]),network]);
    }
    const proof=await this.command('无法核对资源网络',['network','inspect','--format','{{.Driver}} {{index .Labels "'+LABEL+'"}}',network]);
    if(proof!=='bridge '+owner)throw new Fault(503,'资源网络归属校验失败');
    if(this.legacy){
      const bridge=await this.command('无法核对旧版 Docker 资源网桥',['network','inspect','--format','{{index .Options "com.docker.network.bridge.name"}} {{.EnableIPv6}}',network]);
      if(bridge!==legacyBridgeName(owner,true)+' false')throw new Fault(503,'旧版 Docker 资源网桥缺少隔离防护');
    }
    return network;
  }
  private async locate(owner:string,kind:ResourceKind){
    const resource=name(owner,kind);
    const id=await this.command('无法读取托管资源',['container','ls','--all','--quiet','--no-trunc','--filter','name=^/'+resource+'$']);
    if(!id)return undefined;
    if(!idPattern.test(id))throw new Fault(503,'托管资源容器身份不唯一');
    const proof=await this.command('无法核对托管资源',['container','inspect','--format','{{index .Config.Labels "'+LABEL+'"}} {{index .Config.Labels "'+KIND+'"}} {{.State.Running}}',id]);
    if(proof!==owner+' '+kind+' true'&&proof!==owner+' '+kind+' false')throw new Fault(503,'托管资源容器归属校验失败');
    return {id,running:proof.endsWith(' true')};
  }
  private async ensureOne(owner:string,network:string,resource:ManagedResource,check:()=>void){
    const {kind,password}=resource;
    if(!secretPattern.test(password))throw new Fault(503,'托管资源凭据无效');
    let found=await this.locate(owner,kind);
    const credentialRevision=createHash('sha256').update('redis-resource-v1:'+password).digest('hex');
    let existingImage:string|undefined;
    if(kind==='redis'&&found&&!found.running){
      const proof=await this.command('无法核对 Redis 凭据版本',['container','inspect','--format','{{.Image}} {{index .Config.Labels "'+CREDENTIAL+'"}}',found.id]);
      const [image,revision]=proof.split(' ');
      if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new Fault(503,'Redis 原镜像身份无效');
      if(revision!==credentialRevision){
        // Credentials are injected into the config at process creation. Replace only
        // a confirmed stopped resource container, never its data volume or image.
        existingImage=image;
        check();await this.command('无法替换已停止的 Redis 资源',['container','rm',found.id],undefined,15000);
        found=undefined;
      }
    }
    if(!found){
      // Only administrator-selected, locally present service images; no implicit pull.
      const image=await this.command('托管资源镜像尚未安装',['image','inspect','--format','{{.Id}}',existingImage??this.images[kind]]);
      if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new Fault(503,'托管资源镜像无效');
      const service=name(owner,kind),volume=service+'-data';
      const data=kind==='postgres'?'/var/lib/postgresql/data':'/data';
      check();
      await this.command('无法创建托管资源卷',['volume','create','--driver','local','--label',LABEL+'='+owner,'--label',KIND+'='+kind,volume]);
      const proof=await this.command('无法核对托管资源卷',['volume','inspect','--format','{{.Driver}} {{index .Labels "'+LABEL+'"}} {{index .Labels "'+KIND+'"}} {{json .Options}}',volume]);
      if(![('local '+owner+' '+kind+' null'),('local '+owner+' '+kind+' {}')].includes(proof))throw new Fault(503,'托管资源卷归属校验失败');
      const args=['container','create','--name',service,'--label',LABEL+'='+owner,'--label',KIND+'='+kind,'--network',network,'--restart','no','--pull','never','--security-opt','no-new-privileges=true','--pids-limit','256','--memory',kind==='postgres'?'512m':'192m','--log-driver','local','--mount','type=volume,src='+volume+',dst='+data,'--env-file','/dev/stdin'];
      const input=kind==='postgres'
        ?'POSTGRES_PASSWORD='+randomBytes(32).toString('hex')+'\nPOSTGRES_DB=plugin\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust\nPOSTGRES_HOST_AUTH_METHOD=scram-sha-256\n'
        :'MCP_RESOURCE_PASSWORD='+password+'\n';
      const redisCommand=['sh','-c',`umask 077; printf 'bind 0.0.0.0\\nprotected-mode yes\\nappendonly yes\\ndir /data\\nuser default off\\nuser plugin on >%s ~* &* +@all -@admin -@dangerous +select +ping\\n' "$MCP_RESOURCE_PASSWORD" > /tmp/resource.conf; unset MCP_RESOURCE_PASSWORD; exec redis-server /tmp/resource.conf`];
      if(kind==='redis')args.push('--user','redis','--label',CREDENTIAL+'='+credentialRevision);
      check();
      const id=await this.command('无法创建托管资源容器',[...args,image,...(kind==='redis'?redisCommand:[])],input,15000);
      if(!idPattern.test(id))throw new Fault(503,'托管资源容器身份无效');
      found={id,running:false};
    }
    check();
    if(!found.running)await this.command('无法启动托管资源',['container','start',found.id],undefined,15000);
    // Verify service-level credentials, not merely container state. PG role creation is
    // idempotent and does not expose the admin password to the plugin.
    if(kind==='postgres'){
      await this.command('PostgreSQL 尚未就绪',['exec',found.id,'pg_isready','-h','127.0.0.1','-U','postgres','-d','plugin']);
      const verifyPassword=()=>this.command('PostgreSQL 资源账户不可用',['exec','-i',found!.id,'sh','-c','IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -h "$(hostname)" -U plugin -d plugin -Atc "SELECT 1"'],password+'\n',5000);
      let authenticated=false;
      try{authenticated=await verifyPassword()==='1';}catch{}
      if(!authenticated){
      const sql=`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='plugin') THEN CREATE ROLE plugin LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'; ELSE ALTER ROLE plugin PASSWORD '${password}'; END IF; END $$;
ALTER DATABASE plugin OWNER TO plugin;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;`;
      check();
      await this.command('无法初始化 PostgreSQL 独立账户',['exec','-i',found.id,'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-d','plugin'],sql,10000);
      if(await verifyPassword()!=='1')throw new Fault(503,'PostgreSQL 资源验证失败');
      }
    }else{
      const result=await this.command('Redis 资源账户不可用',['exec','-i',found.id,'sh','-c','IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli --user plugin ping'],password+'\n',5000);
      if(result!=='PONG')throw new Fault(503,'Redis 资源验证失败');
    }
    check();
  }
  async ensure(owner:string,resources:ManagedResource[],check:()=>void){
    if(!resources.length)return undefined;
    const network=await this.network(owner,check);
    for(const resource of resources)await this.ensureOne(owner,network,resource,check);
    return network;
  }
  async stop(owner:string,resources:ManagedResource[],check:()=>void){
    for(const {kind} of resources){
      const found=await this.locate(owner,kind);
      if(found?.running){check();await this.command('无法停止托管资源',['container','stop','--timeout','10',found.id],undefined,15000);}
    }
  }
}
