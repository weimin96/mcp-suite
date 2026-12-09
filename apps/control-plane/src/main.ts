import {makeApp,config} from './app.js';
import {Store} from './db.js';
const secrets=config(process.env);
const raw=process.env.MCP_CONTROL_PORT??'9120',host=process.env.MCP_CONTROL_HOST??'127.0.0.1';
if(!/^[0-9]{1,5}$/.test(raw)||Number(raw)>65535)throw new Error('MCP_CONTROL_PORT 无效');
const db=new Store(process.env.MCP_CONTROL_DATABASE_URL??'');
try{await db.init();}catch{await db.close();console.error('控制面数据库初始化失败');process.exit(1);}
const server=makeApp(db,secrets).listen(Number(raw),host,()=>{
  const addr=server.address();if(addr&&typeof addr==='object')console.log('Control Plane listening at http://'+(host.includes(':')?'['+host+']':host)+':'+addr.port);
});
const stop=()=>{server.close(()=>{void db.close().then(()=>process.exit(0));});};
process.once('SIGTERM',stop);process.once('SIGINT',stop);
