import {createHash} from 'node:crypto';

// Contract v1 is also used to verify historical, multi-file release archives.
// Sort only object keys. Arrays, UTF-8 encoding and the signed digest are significant.
export const canonical=(value:unknown):string=>Array.isArray(value)?`[${value.map(canonical).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')}}`:JSON.stringify(value);
export function digest(b:Buffer){return createHash('sha256').update(b).digest('hex');}
