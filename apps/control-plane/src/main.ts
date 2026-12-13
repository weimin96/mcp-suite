import {prepareRuntimeBackend} from './plugin-runtime-executor.js';
import {startMcpSocket} from './plugin-runtime-ingress.js';
import {makeApp,config} from './app.js';
import {PluginRuntimeController,pluginRuntimeOptions} from './plugin-runtime.js';
import {PluginTrustPolicy} from './plugin-trust.js';
import {pluginLicense} from './plugin-license.js';
import {dirname} from 'node:path';
import {Store,sqlitePath} from './db.js';
import {GatewayTraces} from './plugin-gateway-trace.js';
const secrets=config(process.env);
const raw=process.env.MCP_CONTROL_PORT??'9120',host=process.env.MCP_CONTROL_HOST??'127.0.0.1';
if(!/^[0-9]{1,5}$/.test(raw)||Number(raw)>65535)throw new Error('MCP_CONTROL_PORT 无效');
const runtimeOptions=pluginRuntimeOptions(process.env);
const db=new Store(sqlitePath(process.env));
try{await db.init();}catch{await db.close();console.error('控制面数据库初始化失败');process.exit(1);}
const license=pluginLicense({...process.env,MCP_CONTROL_DATA_DIR:process.env.MCP_CONTROL_DATA_DIR??dirname(sqlitePath(process.env))});
const controller=new PluginRuntimeController(db,{...runtimeOptions,trustPolicy:new PluginTrustPolicy(db,process.env),assertCanRun:id=>license.assertCanEnable(id)});
const traces=await GatewayTraces.start(sqlitePath(process.env),process.env);
if(traces.status().storage.degraded||traces.status().exporter.degraded)console.warn('网关追踪降级，请查看管理员追踪状态');
let app;
let mcpSocket:Awaited<ReturnType<typeof startMcpSocket>>;
try{
  await prepareRuntimeBackend(runtimeOptions.docker,db);
  app=makeApp(db,secrets,controller,license,traces);controller.start();
  mcpSocket=await startMcpSocket(app,process.env.MCP_CONTROL_MCP_SOCKET);
}
catch{await traces.close();await controller.close();await db.close();console.error('控制面应用或插件运行控制器初始化失败');process.exit(1);}
const server=app.listen(Number(raw),host,()=>{
  const addr=server.address();if(addr&&typeof addr==='object')console.log('Control Plane listening at http://'+(host.includes(':')?'['+host+']':host)+':'+addr.port);
});
// Large offline uploads have their own size, inactivity and overall deadlines.
if(runtimeOptions.docker&&process.env.MCP_CONTROL_RUNNER_SOCKET&&process.env.MCP_CONTROL_OFFLINE_BUNDLE_DIR)server.requestTimeout=30*60_000;
app.locals.pluginApplicationGateway?.attach(server);
let stopping=false;
const stop=async(code=0)=>{
  if(stopping)return;
  stopping=true;
  app.locals.pluginApplicationGateway?.close();
  const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
  const drain=setTimeout(()=>server.closeAllConnections(),5000);
  drain.unref();
  try{await Promise.all([closed,mcpSocket?.close(),controller.close()]);}
  finally{clearTimeout(drain);await traces.close();await db.close();process.exitCode=code;}
};
server.once('error',()=>{console.error('控制面监听失败');void stop(1);});
process.once('SIGTERM',()=>{void stop();});
process.once('SIGINT',()=>{void stop();});
