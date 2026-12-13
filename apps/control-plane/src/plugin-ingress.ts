import {startMcpIngress} from './plugin-runtime-ingress.js';

const socket=process.env.MCP_CONTROL_MCP_SOCKET;
const port=process.env.MCP_INGRESS_PORT??'9121';
if(!socket||!/^\d{1,5}$/.test(port))throw Error('须指定私有 MCP_CONTROL_MCP_SOCKET 和有效 MCP_INGRESS_PORT');
const ingress=await startMcpIngress(socket,Number(port));
console.log('MCP ingress listening at '+ingress.origin);
let stopping=false;
const stop=()=>{if(stopping)return;stopping=true;void ingress.close().catch(()=>{process.exitCode=1;});};
process.once('SIGTERM',stop);process.once('SIGINT',stop);
