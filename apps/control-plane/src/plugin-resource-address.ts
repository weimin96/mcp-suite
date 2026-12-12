import {Fault} from './model.js';
export type ResourceKind='postgres'|'redis';

// Administrator supplies a pre-provisioned, dedicated, least-privilege account.
// Endpoints deliberately carry only account name, never the password.
export function resourceAddress(kind:ResourceKind,input:unknown){
  const invalid=()=>new Fault(400,'资源须使用独立账户的 PostgreSQL 或 Redis 原生地址（不含密码）');
  if(typeof input!=='string'||input.length>1024||/[\s\x00-\x1f\\]/.test(input))throw invalid();
  let url:URL;
  try{url=new URL(input);}catch{throw invalid();}
  if(url.password||url.search||url.hash||!url.hostname||!url.username||['localhost','127.0.0.1','[::1]','0.0.0.0'].includes(url.hostname.toLowerCase()))throw invalid();
  if(!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(url.username))throw invalid();
  const pg=kind==='postgres';
  if(pg?url.protocol!=='postgresql:':!['redis:','rediss:'].includes(url.protocol))throw invalid();
  if((pg&&url.username.toLowerCase()==='postgres')||(!pg&&url.username.toLowerCase()==='default'))throw invalid();
  if(pg?!/^\/[A-Za-z][A-Za-z0-9_]{0,62}$/.test(url.pathname):!/^\/(0|[1-9][0-9]{0,3})$/.test(url.pathname))throw invalid();
  const port=url.port||String(pg?5432:6379);
  if(Number(port)<1||Number(port)>65535)throw invalid();
  const host=url.hostname.toLowerCase();
  const address=url.protocol+'//'+url.username+'@'+host+':'+port+url.pathname;
  // PostgreSQL roles are cluster-wide and Redis ACL users are server-wide.
  // A different database number or TLS scheme does not make a second account.
  const identity=kind+'|'+host+'|'+port+'|'+url.username;
  return {address,identity};
}
export function resourceConnection(kind:ResourceKind,address:string,password:string){
  const parsed=resourceAddress(kind,address);
  const url=new URL(parsed.address);url.password=password;
  return url.href;
}
