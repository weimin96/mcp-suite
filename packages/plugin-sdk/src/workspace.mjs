import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';

const uuid=z.uuid(), sha=z.string().regex(/^sha256:[a-f0-9]{64}$/);
const mime=z.string().max(156).regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/);
const plugin=z.string().max(96).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
const maxBytes=64*1024*1024;
const fileName=z.string().regex(/^[0-9a-f-]{36}\.[a-z0-9]{1,12}$/);
const keySchema=z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const refSchema=z.strictObject({schemaVersion:z.literal(1),artifactId:uuid,spaceId:uuid,
  revision:z.number().int().positive(),producer:plugin,type:mime,digest:sha,size:z.number().int().positive().max(maxBytes)});
const stepSchema=z.strictObject({schemaVersion:z.literal(1),stepId:uuid,input:refSchema,outputType:mime});
const transformSchema=stepSchema.extend({transferToken:z.string().regex(/^mcpinput_[a-zA-Z0-9_-]{43}$/)});
const resultSchema=z.strictObject({stepId:uuid,inputDigest:sha,file:fileName,key:keySchema});
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const reject=()=>{throw Error('Workspace request does not match this producer');};
const reply=structuredContent=>({content:[],structuredContent});
const denied=()=>({isError:true,content:[{type:'text',text:'Workspace operation unavailable or unauthorized.'}]});
const suffixSchema=z.string().regex(/^[a-z0-9]{1,12}$/);

function storePath(directory) {
  if(!isAbsolute(directory))throw Error('Workspace storage must be an absolute path');
  const root=join(directory,'workspace-v1');
  mkdirSync(root,{mode:0o700,recursive:true});
  const folder=lstatSync(root);
  if(!folder.isDirectory()||(folder.mode&0o077))throw Error('Workspace directory must be private');
  const path=join(root,'producer.sqlite');
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try{
    const info=fstatSync(fd);
    if(!info.isFile()||info.nlink!==1||(info.mode&0o077))throw Error('Workspace file must be private');
  }finally{closeSync(fd);}
  return path;
}

function transferEndpoint(raw) {
  const url=new URL(raw);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||
     url.search||url.hash||/[\\\s?#]/.test(raw))throw Error('Workspace gateway must be an HTTP(S) origin');
  return new URL('/api/workspace/v1/input',url);
}
async function receive(endpoint,{input,transferToken},limit) {
  if(input.size>limit)reject();
  const response=await fetch(endpoint,{headers:{authorization:'Bearer '+transferToken},
    redirect:'error',signal:AbortSignal.timeout(30_000)});
  if(response.status!==200||!response.body||response.headers.get('content-type')?.split(';')[0]!==input.type){
    await response.body?.cancel();reject();
  }
  const chunks=[];let size=0;
  for await(const chunk of response.body) {
    if((size+=chunk.byteLength)>input.size)reject();
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  if(size!==input.size||hash(bytes)!==input.digest)reject();
  return bytes;
}

/** Each installation owns a private, bounded, immutable result store.
 * Authentication of the upstream bearer is required BEFORE register/download.
 * Never trust the two workspace headers from a browser or a public MCP caller. */
export function createWorkspaceProducer({pluginId,directory,conversion}) {
  plugin.parse(pluginId);
  const endpoint=conversion&&transferEndpoint(conversion.gateway);
  const limit=conversion?.maxInputBytes??maxBytes;
  if(conversion){
    mime.parse(conversion.from);mime.parse(conversion.to);suffixSchema.parse(conversion.extension);
    if(!Number.isSafeInteger(limit)||limit<1||limit>maxBytes||typeof conversion.convert!=='function')
      throw Error('Invalid workspace conversion');
  }
  const db=new DatabaseSync(storePath(directory));
  const tickets=new Map(),active=new Set();
  try{
    db.exec('PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON');
    const app=db.prepare('PRAGMA application_id').get().application_id;
    const version=db.prepare('PRAGMA user_version').get().user_version;
    if(app===0&&version===0&&!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()){
      db.exec('BEGIN IMMEDIATE; CREATE TABLE producer (plugin TEXT PRIMARY KEY) STRICT;'+
        'CREATE TABLE files (file TEXT PRIMARY KEY,space TEXT NOT NULL,mime TEXT NOT NULL,digest TEXT NOT NULL,'+
        'bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 67108864),step TEXT,source TEXT,'+
        'CHECK((step IS NULL)=(source IS NULL)), UNIQUE(space,step)) STRICT;'+
        'CREATE INDEX by_source ON files(space,mime,digest) WHERE step IS NULL;'+
        'PRAGMA application_id=1296257111; PRAGMA user_version=1');
      db.prepare('INSERT INTO producer VALUES (?)').run(pluginId);
      db.exec('COMMIT');
    }else if(app!==1296257111||version!==1||db.prepare('SELECT plugin FROM producer').get()?.plugin!==pluginId){
      throw Error('Unexpected workspace database or owner');
    }
  }catch(error){db.close();throw error;}

  function ticket(space,file){
    const now=Date.now();
    for(const [id,item] of tickets)if(item.expires<=now)tickets.delete(id);
    if(tickets.size>=1024)throw Error('Workspace pickup capacity reached');
    const key=randomBytes(32).toString('base64url');
    tickets.set(hash(key),{space,file,expires:now+60_000});
    return key;
  }
  function publish(space,bytes,type,extension,step=null,source=null){
    uuid.parse(space);mime.parse(type);suffixSchema.parse(extension);
    if(!(bytes instanceof Uint8Array)||!bytes.byteLength||bytes.byteLength>maxBytes)reject();
    const digest=hash(bytes);
    db.exec('BEGIN IMMEDIATE');
    let file;
    try{
      if(step===null)file=db.prepare('SELECT file FROM files WHERE space=? AND mime=? AND digest=? AND step IS NULL').get(space,type,digest)?.file;
      if(!file){
        const stats=db.prepare('SELECT COUNT(*) AS count,coalesce(sum(length(bytes)),0) AS size FROM files').get();
        if(stats.count>=4096||stats.size+bytes.byteLength>512*1024*1024)throw Error('Workspace producer storage is full');
        file=randomUUID()+'.'+extension;
        db.prepare('INSERT INTO files VALUES (?,?,?,?,?,?,?)').run(file,space,type,digest,bytes,step,source);
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    return {file,key:ticket(space,file)};
  }

  function download(file,key,spaceId){
    if(!fileName.safeParse(file).success||!keySchema.safeParse(key).success)return;
    const id=hash(key),grant=tickets.get(id);
    if(!grant||grant.expires<=Date.now()||grant.file!==file||(spaceId!==undefined&&spaceId!==grant.space))return;
    tickets.delete(id);
    const row=db.prepare('SELECT space,mime,digest,bytes FROM files WHERE file=? AND space=?').get(file,grant.space);
    if(!row||hash(row.bytes)!==row.digest)return;
    return {bytes:row.bytes,headers:{'X-MCP-Artifact-Space':row.space,'Content-Type':row.mime,
      'Content-Length':String(row.bytes.byteLength),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}};
  }
  function register(server,headers,authenticated){
    // The caller has already authenticated a dedicated service bearer or
    // verified the signed scoped-v2 request. Scope proof never comes from args.
    const space=headers['x-mcp-workspace-space'],keyId=headers['x-mcp-workspace-key-id'];
    const permitted=uuid.safeParse(space).success&&uuid.safeParse(keyId).success&&
      (authenticated==='service'||authenticated?.kind==='request'&&authenticated.spaceId===space&&authenticated.keyId===keyId);
    server.registerTool('workspace_artifact_ticket',{
      description:'Workspace-only: issue a one-use ticket for a verified artifact.',
      inputSchema:z.strictObject({ref:refSchema,file:fileName}),outputSchema:z.strictObject({key:keySchema}),
      annotations:{readOnlyHint:true,openWorldHint:false},
    },({ref,file})=>{
      if(!permitted||ref.spaceId!==space||ref.producer!==pluginId)return denied();
      const record=db.prepare('SELECT digest,mime,length(bytes) AS size FROM files WHERE file=? AND space=?').get(file,space);
      if(!record||record.digest!==ref.digest||record.mime!==ref.type||record.size!==ref.size)return denied();
      return reply({key:ticket(space,file)});
    });
    if(!conversion)return;
    async function perform(args,readOnly){
      const {stepId,input,outputType}=args;
      if(!permitted||input.spaceId!==space||input.type!==conversion.from||outputType!==conversion.to)return denied();
      const operation=space+':'+stepId;
      const source=hash(JSON.stringify([input.producer,input.artifactId,input.revision,input.type,input.digest,input.size,outputType]));
      const existing=db.prepare('SELECT file,source FROM files WHERE space=? AND step=?').get(space,stepId);
      const result=proof=>reply({stepId,inputDigest:input.digest,...proof});
      if(existing)return existing.source===source?result({file:existing.file,key:ticket(space,existing.file)}):denied();
      if(readOnly||active.has(operation)||active.size>=4)return denied();
      active.add(operation);
      try{
        const bytes=await receive(endpoint,args,limit);
        const output=await conversion.convert(bytes);
        return result(publish(space,output,outputType,conversion.extension,stepId,source));
      }catch(error){
        // A malformed document may carry sensitive text. Do not include it,
        // upstream addresses, tickets, query strings or the original exception.
        console.warn('Workspace conversion failed:',pluginId,stepId,error instanceof Error?error.name:'failure');
        return denied();
      }finally{active.delete(operation);}
    }
    server.registerTool('workspace_transform',{
      title:conversion.title,description:'Workspace-only: convert one approved artifact into an immutable result.',
      inputSchema:transformSchema,outputSchema:resultSchema,
      annotations:{readOnlyHint:false,idempotentHint:true,destructiveHint:false,openWorldHint:false},
      _meta:{'mcp-suite.io/workspace':{version:1,conversions:[{from:conversion.from,to:conversion.to}]}},
    },args=>perform(args,false));
    server.registerTool('workspace_result',{
      description:'Workspace-only: recover an existing result without re-executing.',
      inputSchema:stepSchema,outputSchema:resultSchema,annotations:{readOnlyHint:true,openWorldHint:false},
    },args=>perform(args,true));
  }
  return {register,download,publish:(space,bytes,type,extension)=>publish(space,bytes,type,extension),
    close(){tickets.clear();db.close();}};
}
