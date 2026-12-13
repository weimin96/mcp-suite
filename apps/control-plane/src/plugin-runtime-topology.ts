import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {basename,dirname,isAbsolute,normalize} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {Fault} from './model.js';

export type RunnerPoolSpec=Readonly<{sockets:readonly string[];fingerprint:string}>;
export type RunnerTopology=Readonly<{fingerprint:string;members:number;daemon:string}>;
const invalid=():never=>{throw new Error('MCP_CONTROL_RUNNER_POOL 须为同一私有目录中 2–8 个不同的绝对 Unix socket 路径组成的 JSON 数组');};

export function runnerPoolSpec(env:NodeJS.ProcessEnv):RunnerPoolSpec|undefined {
  const raw=env.MCP_CONTROL_RUNNER_POOL;
  if(raw===undefined)return;
  let sockets:unknown;
  try{sockets=JSON.parse(raw);}catch{return invalid();}
  if(!Array.isArray(sockets)||sockets.length<2||sockets.length>8||new Set(sockets).size!==sockets.length)return invalid();
  for(const path of sockets){
    if(typeof path!=='string'||!isAbsolute(path)||path.endsWith('/')||normalize(path)!==path||Buffer.byteLength(path)>100||
      !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.sock$/.test(basename(path))||/[\x00-\x1f]/.test(path)||
      dirname(path)!==dirname(sockets[0]))return invalid();
  }
  // The order is part of the deployment contract. Changing it, even with
  // identical socket names, would move existing owners between executors.
  const fingerprint=createHash('sha256').update(JSON.stringify(['unix-owner-v1',sockets])).digest('hex');
  return Object.freeze({sockets:Object.freeze(sockets),fingerprint});
}
export function runnerPoolMember(env:NodeJS.ProcessEnv){
  const spec=runnerPoolSpec(env);
  if(!spec)return;
  const slot=spec.sockets.indexOf(env.MCP_CONTROL_RUNNER_SOCKET??'');
  if(slot<0)throw new Fault(409,'Runner 未登记在指定的固定分区中');
  return {spec,slot};
}

// The permanent fingerprint describes placement. The short-lived probe
// additionally proves both participants see the same local SQLite file.
// A cold restore can change the inode, so do not persist the second value.
export function runnerRegistryIdentity(path:string|undefined){
  if(!path||!isAbsolute(path))throw new Fault(503,'固定分区需要本机私有登记文件');
  const info=lstatSync(path,{bigint:true});
  if(!info.isFile()||(info.mode&0o077n)!==0n||info.uid!==BigInt(process.getuid?.()??-1))
    throw new Fault(503,'固定分区需要本机私有登记文件');
  return createHash('sha256').update('registry:v1:'+info.dev+':'+info.ino).digest('hex');
}
export function runnerProbeFingerprint(spec:RunnerPoolSpec,registryIdentity:string){
  return createHash('sha256').update('pool-probe:v1:'+spec.fingerprint+':'+registryIdentity).digest('hex');
}

// On-host capability proof, not a remote attestation. No paths, registry
// records or credentials leave the worker. An old single-runner response
// cannot be interpreted as agreement to a new topology.
export function runnerPoolProbe(env:NodeJS.ProcessEnv,daemon:string){
  const member=runnerPoolMember(env);
  if(!member)throw new Fault(409,'Runner 未启用固定分区');
  const fingerprint=runnerProbeFingerprint(member.spec,runnerRegistryIdentity(env.MCP_CONTROL_SQLITE_PATH));
  return {daemon,fingerprint,slot:member.slot};
}
export function runnerSlot(owner:string,count:number){
  if(!/^[a-f0-9]{32}$/.test(owner))throw new Fault(409,'插件运行归属无效');
  return Number.parseInt(owner.slice(0,8),16)%count;
}
export function readRunnerTopology(db:DatabaseSync):RunnerTopology|undefined {
  const row=db.prepare('SELECT fingerprint,members,daemon FROM mcp_runner_topology_v1').get();
  if(!row)return;
  return {fingerprint:String(row.fingerprint),members:Number(row.members),daemon:String(row.daemon)};
}
export function assertRunnerTopology(sealed:RunnerTopology|undefined,spec:RunnerPoolSpec|undefined){
  if(sealed?.fingerprint!==spec?.fingerprint||sealed?.members!==spec?.sockets.length)
    throw new Fault(409,'Runner 拓扑与已登记的固定分区不一致，拒绝自动迁移');
}
export function pinRunnerTopology(db:DatabaseSync,expected:RunnerTopology|undefined){
  const current=readRunnerTopology(db);
  if(current) {
    if(current.fingerprint!==expected?.fingerprint||current.members!==expected.members||current.daemon!==expected.daemon)
      throw new Fault(409,'Runner 拓扑或守护进程与登记不一致，拒绝自动迁移');
    return;
  }
  if(expected){
    if(db.prepare('SELECT 1 FROM mcp_plugins LIMIT 1').get())throw new Fault(409,'Runner 池只允许在空插件登记库中首次启用');
    db.prepare('INSERT INTO mcp_runner_topology(singleton,fingerprint,members,daemon) VALUES(1,?,?,?)')
      .run(expected.fingerprint,expected.members,expected.daemon);
  }
}
