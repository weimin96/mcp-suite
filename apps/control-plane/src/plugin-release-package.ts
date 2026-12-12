import {
  ReleasePackageError, parsePluginReleasePackage as parse, unpackPluginArchive as unpack,
} from '@mcp-suite/control-contracts/plugin-release';
import {Fault} from './model.js';
export {MAX_ENVELOPE,digest} from '@mcp-suite/control-contracts/plugin-release';

export function checkedRelease<T>(read:()=>T):T {
  try {return read();}
  catch(error) {
    if(error instanceof ReleasePackageError)throw new Fault(error.status,error.message);
    throw error;
  }
}

export function unpackPluginArchive(input:Buffer){
  return checkedRelease(()=>unpack(input));
}

export function parsePluginReleasePackage(body:unknown,trustedRaw=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]'){
  return checkedRelease(()=>parse(body,trustedRaw));
}
