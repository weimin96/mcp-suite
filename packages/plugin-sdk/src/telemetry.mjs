import {isScopedPluginSecret,verifyPluginScope} from '../dist/plugin-identity.js';
import {isPluginId} from '../dist/plugin-manifest.js';
import {BoundaryTraces,validTraceBinding} from '../dist/plugin-otlp.js';

// Optional observer, not authentication middleware. No request values are
// returned. A missing or modified trace must not change business behavior.
export function createScopedPluginTelemetry({pluginId,secret,endpoint}){
  if(!isPluginId(pluginId)||!isScopedPluginSecret(secret))throw Error('Invalid scoped telemetry configuration');
  const traces=new BoundaryTraces(endpoint,'product');
  const active=new WeakSet();
  return Object.freeze({
    observe(req,res){
      if(!traces.enabled||res.destroyed||res.writableEnded||active.has(res))return;
      const headers=req.headers;
      const token=typeof headers.authorization==='string'?/^Bearer ([!-~]+)$/.exec(headers.authorization)?.[1]:undefined;
      const parent=headers.traceparent;
      if(!token||!verifyPluginScope(secret,token,'request',pluginId)||
        !validTraceBinding(secret,token,parent,headers['x-mcp-suite-trace-proof']))return;
      const span=traces.start(null,parent,headers['x-mcp-trace-id']);
      if(!span)return;
      active.add(res);
      const finish=()=>{
        res.off('finish',finish);
        res.off('close',finish);
        span.finish(!res.writableFinished||res.statusCode>=400);
      };
      res.once('finish',finish);
      res.once('close',finish);
    },
    status:()=>traces.status(),
    close:()=>traces.close(),
  });
}
