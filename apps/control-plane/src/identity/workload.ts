import {createHmac,timingSafeEqual} from 'node:crypto';
import {Fault} from '../model.js';

export type Workload = Readonly<{owner:string;revision:number}>;
const domain='mcp-suite/workload-identity/v1\0';
const pattern=/^mcpwork_([a-f0-9]{32})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/;

/** A workload proves a generation; it cannot directly invoke a tool or
 * select its own source plugin. Authority comes from a separate edge. */
export class WorkloadIdentities {
  private readonly key?:Buffer;
  constructor(master?:Buffer){
    if(master)this.key=createHmac('sha256',master).update(domain).digest();
  }
  get available(){return this.key!==undefined;}
  issue({owner,revision}:Workload){
    if(!this.key)throw new Fault(503,'工作负载身份签发未配置');
    if(!/^[a-f0-9]{32}$/.test(owner)||!Number.isSafeInteger(revision)||revision<0)throw new Fault(503,'工作负载代际无效');
    const payload='mcpwork_'+owner+'.'+revision;
    return payload+'.'+createHmac('sha256',this.key).update(payload).digest('base64url');
  }
  authenticate(raw:string):Workload{
    const parts=pattern.exec(raw);
    if(!parts||!Number.isSafeInteger(Number(parts[2]))||!this.available)throw new Fault(401,'工作负载身份无效');
    const workload={owner:parts[1],revision:Number(parts[2])};
    if(!timingSafeEqual(Buffer.from(this.issue(workload)),Buffer.from(raw)))throw new Fault(401,'工作负载身份无效');
    return workload;
  }
}

// Match the token itself in a raw value, a URL or a structured setting.
// An ordinary name sharing just a prefix is not a credential.
const proofMaterial=/mcpwork_[a-f0-9]{32}\.\d{1,16}\.[A-Za-z0-9_-]{43}|mcpenroll_[A-Za-z0-9_-]{43}/;
const callMaterial=new RegExp(proofMaterial.source+'|mcpcall_[A-Za-z0-9_-]{43}','g');
export function containsCallProof(text:string){return proofMaterial.test(text);}

/** Include past generations as well: logs can outlive a credential. */
export function redactCallCredentials(text:string){
  return text.replace(callMaterial,'[REDACTED]');
}
