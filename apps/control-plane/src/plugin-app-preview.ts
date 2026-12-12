import type {GatewaySessions, Target, UpstreamBudget} from './plugin-gateway-transport.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {transientMcp} from './plugin-gateway-transient.js';
import {Fault} from './model.js';

const MIME='text/html;profile=mcp-app';
const TOOL=/^[A-Za-z0-9_.-]{1,128}$/;
const obj=(v:unknown):Record<string,unknown>|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
type PreviewAction={action:'discover'|'read'|'call';tool?:string;arguments?:Record<string,unknown>};

export function previewInput(input:unknown):PreviewAction&{key:string}{
 const body=obj(input);
 if(!body||Object.keys(body).some(k=>!['action','tool','arguments','key'].includes(k))||typeof body.key!=='string'||!/^mcpplug_[A-Za-z0-9_-]{43}$/.test(body.key))throw new Fault(400,'需要独立插件访问密钥');
 const action=body.action;
 if(action!=='discover'&&action!=='read'&&action!=='call')throw new Fault(400,'无效预览操作');
 if(action==='discover'){
  if(body.tool!==undefined||body.arguments!==undefined)throw new Fault(400,'无效发现参数');
  return {action,key:body.key};
 }
 if(typeof body.tool!=='string'||!TOOL.test(body.tool))throw new Fault(400,'无效工具名称');
 const args=body.arguments===undefined?{}:obj(body.arguments);
 if(!args||action==='read'&&body.arguments!==undefined)throw new Fault(400,'无效工具参数');
 return {action,key:body.key,tool:body.tool,arguments:args};
}

export async function previewMcp(sessions: GatewaySessions, budget: UpstreamBudget, owner: string, pluginId: string,
  resolve: (sessionId: string) => Promise<Target>, input: PreviewAction, signal: AbortSignal, trace: GatewayTrace) {
  return transientMcp(sessions, budget, owner, pluginId, resolve, signal, trace, async (client, admitted) => {
    const {list} = await trace.measure('discovery', () => client.tools(admitted));
    const views: {name: string; title: string; uri: string; inputSchema: Record<string, unknown>}[] = [];
    for (const tool of list) {
      const meta = obj(tool._meta), ui = obj(meta?.ui), uri = ui?.resourceUri ?? meta?.['ui/resourceUri'];
      const schema = obj(tool.inputSchema);
      if (typeof tool.name !== 'string' || !schema || typeof uri !== 'string' || uri.length > 1024 ||
          !/^ui:\/\/[^\s\u0000-\u001f]+$/.test(uri)) continue;
      if (views.some(v => v.name === tool.name) || views.length >= 128) throw new Fault(502, 'UI 工具列表重复或超过上限');
      views.push({name: tool.name, title: typeof tool.title === 'string' ? tool.title.slice(0, 128) : tool.name,
        uri, inputSchema: schema});
    }
    if (input.action === 'discover') return {tools: views.map(({uri, ...view}) => view)};
    const view = views.find(v => v.name === input.tool);
    if (!view) throw new Fault(404, '此工具未声明 MCP Apps 界面');
    if (input.action === 'call') {
      const reply = await client.rpc(pluginId, 'tools/call', {name: view.name, arguments: input.arguments ?? {}});
      const result = obj(reply.result);
      if (reply.error || !result || Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
        throw new Fault(502, '工具结果过大或无效');
      }
      return {result};
    }
    const reply = await client.rpc(pluginId, 'resources/read', {uri: view.uri});
    const resource = obj(reply.result);
    if (reply.error || !Array.isArray(resource?.contents) || resource.contents.length !== 1) throw new Fault(502, 'MCP Apps 资源无效');
    const content = obj(resource.contents[0]);
    if (!content || content.uri !== view.uri || content.mimeType !== MIME ||
        (typeof content.text === 'string') === (typeof content.blob === 'string')) throw new Fault(502, 'MCP Apps MIME 或内容无效');
    let html: string;
    if (typeof content.text === 'string') html = content.text;
    else try { html = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.from(String(content.blob), 'base64')); }
    catch { throw new Fault(502, 'MCP Apps HTML 编码无效'); }
    if (!html || Buffer.byteLength(html) > 256 * 1024) throw new Fault(502, 'MCP Apps HTML 超过预览限制');
    return {html, tool: view.name};
  }, {mimeTypes: [MIME]});
}
