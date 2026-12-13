import type {IncomingMessage, ServerResponse} from 'node:http';

export interface ScopedPluginTelemetry {
  /** Observe after application authentication. Never grants or denies access. */
  observe(req:IncomingMessage,res:ServerResponse):void;
  status():{mode:string;degraded:boolean;pending:number;delivered:number;dropped:number;failedBatches:number};
  close():Promise<void>;
}
export function createScopedPluginTelemetry(options:{
  pluginId:string;secret:string;endpoint?:string;
}):ScopedPluginTelemetry;
