import {connect} from 'node:net';
import {Fault} from './model.js';

export const legacyGuardSocket='/run/mcp-suite-legacy-guard/proof.sock';
// Bind the host proof to the daemon inspected by this Runner. The socket is
// installed by the operator on the Docker host and never mounted in plugins.
export function checkLegacyLoopbackGuard(daemon:string,path=legacyGuardSocket):Promise<void>{
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(new Fault(503,'旧版 Docker 需要有效的主机回环及桥接隔离防护'));
    const socket=connect(path);
    let output='';
    socket.setEncoding('utf8');
    socket.setTimeout(3000,()=>socket.destroy(Error('guard timeout')));
    socket.on('data',chunk=>{
      output+=chunk;
      if(output.length>256)socket.destroy(Error('guard response limit'));
    });
    socket.once('error',fail);
    socket.once('close',hadError=>{
      if(!hadError&&output==='mcp-suite-legacy-guard-v1 '+daemon+'\n')resolve();
      else fail();
    });
  });
}

export const legacyBridgeName=(owner:string,resource=false)=>'mcps'+(resource?'r':'a')+owner.slice(0,10);
