import type {IncomingHttpHeaders} from 'node:http';

export type WorkspaceIdentity = {kind:'request'|'viewer'|'viewer-request';spaceId:string;keyId:string};
export type WorkspaceConversion = {
  gateway:string;
  title:string;
  from:string;
  to:string;
  extension:string;
  maxInputBytes?:number;
  /** Pure, bounded conversion only: no independent side effects. */
  convert:(input:Buffer)=>Uint8Array|Promise<Uint8Array>;
};
export type WorkspaceProducer = {
  /** Call only AFTER dedicated upstream bearer validation or scoped-v2 verification.
   * Both the v1 and v2 McpServer registerTool overloads are supported. */
  register(server:{registerTool(...args:never[]):unknown},headers:IncomingHttpHeaders,authenticated:WorkspaceIdentity|'service'):void;
  /** The Space here must come from a verified native identity, never a user argument. */
  publish(spaceId:string,bytes:Uint8Array,type:string,extension:string):{file:string;key:string};
  /** Authenticate the caller first. For scoped-v2 pass the signed Space as well. */
  download(file:string,key:unknown,spaceId?:string):{bytes:Uint8Array;headers:Record<string,string>}|undefined;
  close():void;
};
export function createWorkspaceProducer(options:{pluginId:string;directory:string;conversion?:WorkspaceConversion}):WorkspaceProducer;
