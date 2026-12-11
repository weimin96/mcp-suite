import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname} from 'node:path';

/** Shared bounded child-process boundary for both trusted IFC Python CLIs.
 * Input is sent on stdin only; no request-controlled path, shell or temporary
 * file is used. stdout and stderr are bounded and a timeout kills the whole
 * process group. */
export const IFC_MAX_OUTPUT_BYTES=64*1024*1024;
const MAX_STDERR_BYTES=64*1024;
const MIN_TIMEOUT_MS=100;
const MAX_TIMEOUT_MS=600_000;
const DEFAULT_TIMEOUT_MS=120_000;

export type IfcProcessErrorCode=
  'ifc_process_unavailable'|'ifc_process_timeout'|'ifc_process_output_limit'|
  'ifc_process_config_invalid';

export class IfcProcessError extends Error{
  constructor(readonly code:IfcProcessErrorCode,message:string,readonly status:number){
    super(message);
    this.name='IfcProcessError';
  }
}

/** Only the interpreter is operator-configurable; it must be an absolute path
 * to an existing executable. */
export function configuredIfcPython():string{
  const value=process.env.MODRA_IFC_PYTHON;
  if(!value||!value.trim()){
    throw new IfcProcessError('ifc_process_unavailable',
      'IFC 处理不可用：未配置 MODRA_IFC_PYTHON',503);
  }
  if(!value.startsWith('/')){
    throw new IfcProcessError('ifc_process_unavailable',
      'IFC 处理不可用：MODRA_IFC_PYTHON 必须是绝对路径',503);
  }
  if(!existsSync(value)){
    throw new IfcProcessError('ifc_process_unavailable',
      'IFC 处理不可用：MODRA_IFC_PYTHON 指向的解释器不存在',503);
  }
  return value;
}

export function configuredIfcTimeout():number{
  const raw=process.env.MODRA_IFC_TIMEOUT_MS;
  if(raw===undefined||raw==='')return DEFAULT_TIMEOUT_MS;
  const value=Number(raw);
  if(!Number.isInteger(value)||value<MIN_TIMEOUT_MS||value>MAX_TIMEOUT_MS){
    throw new IfcProcessError('ifc_process_config_invalid',
      `MODRA_IFC_TIMEOUT_MS 必须是 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 之间的整数`,503);
  }
  return value;
}

export function runIfcProcess(python:string,scriptPath:string,input:Uint8Array):Promise<Buffer>{
  if(!existsSync(scriptPath)){
    return Promise.reject(new IfcProcessError('ifc_process_unavailable',
      'IFC 处理不可用：处理脚本不存在',503));
  }
  const timeout=configuredIfcTimeout();
  return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(error?:Error,output?:Buffer)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(error)reject(error);else resolve(output??Buffer.alloc(0));
    };
    const child=spawn(python,[scriptPath],{
      shell:false,
      // A separate process group lets the timeout kill the interpreter and
      // any child workers it started, instead of only the wrapper process.
      detached:process.platform!=='win32',
      cwd:dirname(scriptPath),
      env:{
        PATH:process.env.PATH??'',
        PYTHONIOENCODING:'utf-8',
        PYTHONDONTWRITEBYTECODE:'1',
        PYTHONNOUSERSITE:'1',
        LANG:'C.UTF-8'
      },
      stdio:['pipe','pipe','pipe']
    });
    const chunks:Buffer[]=[];
    let outputBytes=0;
    let stderrBytes=0;
    const stderr:Buffer[]=[];
    let failure:IfcProcessError|undefined;
    const fail=(error:IfcProcessError)=>{
      if(failure||settled)return;
      failure=error;
      try{
        if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');
        else child.kill('SIGKILL');
      }catch{/* The process may already have exited. */}
      child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();
      child.unref();
      finish(error);
    };
    const timer=setTimeout(()=>fail(new IfcProcessError('ifc_process_timeout',
      `IFC 处理超时（${Math.round(timeout/1000)} 秒）`,504)),timeout);
    child.stdout.on('data',(chunk:Buffer)=>{
      outputBytes+=chunk.length;
      if(outputBytes>IFC_MAX_OUTPUT_BYTES){
        fail(new IfcProcessError('ifc_process_output_limit',
          `IFC 处理输出超过 ${IFC_MAX_OUTPUT_BYTES/1024/1024} MiB 上限`,502));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data',(chunk:Buffer)=>{
      if(stderrBytes>=MAX_STDERR_BYTES)return;
      stderrBytes+=chunk.length;
      stderr.push(chunk.subarray(0,MAX_STDERR_BYTES));
    });
    child.on('error',()=>finish(new IfcProcessError('ifc_process_unavailable',
      'IFC 处理不可用：无法启动处理进程',503)));
    child.stdin.on('error',()=>{/* A processing failure is reported through exit/stdout. */});
    child.on('close',(code)=>{
      if(failure){finish(failure);return;}
      if(stderr.length&&code!==0)
        console.error('IFC process stderr:',Buffer.concat(stderr).toString('utf8').slice(0,2_000));
      const output=Buffer.concat(chunks);
      finish(undefined,output);
    });
    child.stdin.end(Buffer.from(input));
  });
}
