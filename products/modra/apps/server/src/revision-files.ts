import {closeSync,existsSync,fsyncSync,openSync,renameSync,rmSync,writeFileSync} from 'node:fs';

export function writeAtomicFile(path:string,content:string|Uint8Array){
  const temp=path+'.'+crypto.randomUUID()+'.tmp';
  let descriptor:number|undefined;
  try{
    descriptor=openSync(temp,'wx');
    writeFileSync(descriptor,content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor=undefined;
    renameSync(temp,path);
  }finally{
    if(descriptor!==undefined)closeSync(descriptor);
    if(existsSync(temp))rmSync(temp,{force:true});
  }
}

/** A revision becomes visible only after data and metadata are complete.
 * A crash before replacing the head leaves an uncommitted, reusable revision.
 */
export function publishRevision(files:{snapshot:string;metadata:string;head:string},
  content:string,metadata:string,write=writeAtomicFile){
  write(files.snapshot,content);
  write(files.metadata,metadata);
  write(files.head,content);
}
