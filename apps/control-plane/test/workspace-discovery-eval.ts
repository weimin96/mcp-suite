import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import type {DiscoveryModel} from '../src/workspace-semantic.js';
import {base,fixture,ids} from './workspace-fixture.js';

// These are synthetic declarations, not product contracts. All selectable
// probes are read-only. No discovery implementation imports this corpus.
const definitions=[
  [
    ['inspectHeight','建筑高度分析','统计区域内的建筑屋顶高度分布','建筑','gis'],
    ['exportParcelGeoJSON','导出地块边界','输出单个地块范围的矢量坐标','GeoJSON','地块'],
    ['districtSummary','城区概览','查询指定行政区的用地摘要','地图','土地'],
    ['parcelHistory','地块历史','地籍变更版本对照','地块','版本'],
    ['freezeViewport','抓取视图快照','保存当前地图视口截图','图片','地图'],
    ['mapLegend','符号图例','获取专题地图的图例说明','地图','图例'],
  ],
  [
    ['inspectBuilding','检查建筑物模型','检查三维建筑物模型中的异常','模型','建筑'],
    ['sectionCut','建筑剖面图','按剖切线生成立面和剖面','模型','制图'],
    ['meshRepair','网格修复','缝合网格裂隙及修复重叠面','网格','拓扑'],
    ['listViewpoints','场景视角','列出已保存的相机视点','相机','场景'],
    ['exportModelGLB','导出建模成果','输出三维网格模型','glb','模型'],
    ['volumeEstimate','体积测算','估算模型实体的体积','几何','模型'],
  ],
  [
    ['makeChart','生成统计图','根据数据生成柱状图与趋势图','图表','办公'],
    ['exportSlidesPDF','导出演示稿','将幻灯片转成便携文档','PDF','办公'],
    ['speakerNotes','提取演讲备注','按页提取讲稿内容','办公','备注'],
    ['slideHistory','演示稿历史','查看修改版本记录','办公','版本'],
    ['checkTypography','文字排版检查','查看字体稽核结果','文档','排版'],
    ['previewSlide','页面预览','生成演示页面的缩略图','办公','图片'],
  ],
];
function declaration([name,title,description,...tags]:string[]){
  return {name,title,description,annotations:{readOnlyHint:true},_meta:{'mcp-suite.io/tags':tags},
    inputSchema:{type:'object',required:['probe'],properties:{probe:{type:'string',enum:['read-only']}}}};
}
const corpus=definitions.map(rows=>[...rows,...Array.from({length:200-rows.length},(_,i)=>
  ['query_record_'+i,'查询记录 '+i,'查询指定记录的摘要与基本信息','检索'])].map(declaration));
export const tools=(plugin:string)=>corpus[ids.indexOf(plugin)];

type Task={query:string; expected:string[]};
const target=(index:number,name:string)=>ids[index]+':'+name;
export const development:Task[]=[
  {query:'查看地块边界',expected:[target(0,'exportParcelGeoJSON')]},
  {query:'修复网格',expected:[target(1,'meshRepair')]},
  {query:'提取讲稿的备注',expected:[target(2,'speakerNotes')]},
  {query:'查询指定城区概览的记录摘要',expected:[target(0,'districtSummary')]},
  {query:'检查字体',expected:[target(2,'checkTypography')]},
  {query:'对指定区域进行建筑高度分析，并生成统计图',expected:[target(0,'inspectHeight'),target(2,'makeChart')]},
  {query:'打印机耗材',expected:[]},
];
// Fixed evaluation split: distinct phrasing, bilingual identifiers, distractors,
// multi-tool requests and abstentions. Keep all cases and denominators visible.
export const holdout:Task[]=[
  {query:'这个地块发生过哪几次地籍变更',expected:[target(0,'parcelHistory')]},
  {query:'帮忙输出GeoJSON地块坐标',expected:[target(0,'exportParcelGeoJSON')]},
  {query:'提取当前的地图视口截图',expected:[target(0,'freezeViewport')]},
  {query:'查询指定地图的图例说明和基本信息',expected:[target(0,'mapLegend')]},
  {query:'估算几何体积',expected:[target(1,'volumeEstimate')]},
  {query:'列出相机视点',expected:[target(1,'listViewpoints')]},
  {query:'export_model_glb',expected:[target(1,'exportModelGLB')]},
  {query:'请按剖切线绘制建筑剖面图',expected:[target(1,'sectionCut')]},
  {query:'幻灯片输出PDF',expected:[target(2,'exportSlidesPDF')]},
  {query:'查询指定演示稿的版本记录摘要',expected:[target(2,'slideHistory')]},
  {query:'预览缩略图',expected:[target(2,'previewSlide')]},
  {query:'speakerNotes',expected:[target(2,'speakerNotes')]},
  {query:'对比地块历史，再测算模型实体的体积',expected:[target(0,'parcelHistory'),target(1,'volumeEstimate')]},
  {query:'检查建筑物模型后生成柱状图',expected:[target(1,'inspectBuilding'),target(2,'makeChart')]},
  {query:'燃油消耗和曲轴转速',expected:[]},
  {query:'恢复数据库连接池',expected:[]},
  {query:'transcribe podcast',expected:[]},
];
// Recorded after the ranking rules were frozen. Report this split separately;
// do not tune the ranker or drop negative/semantic cases to improve its score.
export const verification:Task[]=[
  {query:'把地块范围导出成矢量文件',expected:[target(0,'exportParcelGeoJSON')]},
  {query:'请给出模型拓扑修复工具',expected:[target(1,'meshRepair')]},
  {query:'相机视角和文字排版',expected:[target(1,'listViewpoints'),target(2,'checkTypography')]},
  {query:'生成柱状图，提取备注',expected:[target(2,'makeChart'),target(2,'speakerNotes')]},
  {query:'EXPORTSLIDESPDF',expected:[target(2,'exportSlidesPDF')]},
  {query:'查看城市专题图例',expected:[target(0,'mapLegend')]},
  {query:'给这栋楼算一下有多高',expected:[target(0,'inspectHeight')]},
  {query:'播放背景音乐',expected:[]},
  {query:'activate wind turbine',expected:[]},
];

type Hit={pluginId:string;name:string};
type Measure=(value:unknown)=>number;
export async function evaluate(t:TestContext,tasks:Task[],countTokens?:Measure,discovery?:DiscoveryModel){
  const f=await fixture(t,{tools,discovery});
  const mode=discovery?{mode:'hybrid'}:{};
  const catalog=base+'/capabilities',auth=f.editor.key;
  const inventoryStart=performance.now();
  const inventory=await f.api(catalog,auth);
  const catalogMs=performance.now()-inventoryStart;
  assert.equal(inventory.unavailable,0);
  assert.equal(inventory.plugins.reduce((n:number,p:{toolCount:number})=>n+p.toolCount,0),600);
  const sessions=new Map<string,Record<string,string>>();
  async function rpc(id:string,method:string,params:unknown){
    const notification=method==='notifications/initialized';
    const response=await f.raw('/mcp/'+id,auth,'POST',
      {jsonrpc:'2.0',...(!notification&&{id:1}),method,params},sessions.get(id));
    if(notification){assert.equal(response.status,202);return;}
    assert.equal(response.status,200);
    const reply=await response.json();
    assert.ok(!reply.error&&reply.result);
    if(method==='initialize'){
      const sid=response.headers.get('mcp-session-id');assert.ok(sid);
      sessions.set(id,{'mcp-session-id':sid,'mcp-protocol-version':reply.result.protocolVersion});
    }
    return reply.result;
  }
  const full=[];
  let fullListMs=0;
  for(const id of ids){
    await rpc(id,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'catalog-probe',version:'1'}});
    await rpc(id,'notifications/initialized',{});
    const start=performance.now();
    const {tools:list}=await rpc(id,'tools/list',{});
    fullListMs+=performance.now()-start;
    assert.deepEqual(list,tools(id));
    full.push({pluginId:id,tools:list});
  }
  let relevant=0,found=0,selected=0,wrong=0,complete=0,negative=0,falsePositive=0,bytes=0,tokens=0;
  const latency:number[]=[],withDetails:number[]=[];
  const missedTasks:number[]=[],falseRecommendations:number[]=[];
  let modelQueries=0,accepted=0;
  const fallbacks:Record<string,number>={};
  for(const [index,{query,expected}] of tasks.entries()){
    const start=performance.now();
    const {results,unavailable,ranking}=await f.api(catalog+'/search',auth,'POST',{query,limit:3,...mode});
    const searchMs=performance.now()-start;
    if(discovery){
      if(ranking.mode==='hybrid'){modelQueries++;if(ranking.accepted)accepted++;}
      else fallbacks[ranking.reason]=(fallbacks[ranking.reason]??0)+1;
    }else assert.equal(ranking,undefined);
    latency.push(searchMs);
    assert.equal(unavailable,0);
    assert.ok(!JSON.stringify(results).includes('inputSchema'));
    const key=(hit:Hit)=>hit.pluginId+':'+hit.name;
    const ranked=results.map(key);
    relevant+=expected.length;
    found+=expected.filter(id=>ranked.includes(id)).length;
    // Deterministic consumer knows the number of requested outputs, not the
    // answer. A negative task must return an empty shortlist to count as safe.
    if(!expected.length){
      negative++;
      if(ranked.length){falsePositive++;falseRecommendations.push(index+1);}
      continue;
    }
    const chosen:Hit[]=results.slice(0,expected.length);
    const delivered:string[]=[],contracts=[];
    let detailsMs=0;
    for(const hit of chosen){
      selected++;
      if(!expected.includes(key(hit)))wrong++;
      const detailStart=performance.now();
      const detail=await f.api(catalog+'/'+hit.pluginId+'/'+hit.name,auth);
      detailsMs+=performance.now()-detailStart;
      assert.equal(detail.tool.name,hit.name);
      assert.equal(detail.tool.annotations.readOnlyHint,true);
      contracts.push(detail);
      const result=await rpc(hit.pluginId,'tools/call',{name:hit.name,arguments:{probe:'read-only'}});
      assert.equal(result.content[0].text,key(hit));
      delivered.push(result.content[0].text);
    }
    withDetails.push(searchMs+detailsMs);
    if(expected.every(id=>delivered.includes(id)))complete++;
    else missedTasks.push(index+1);
    const payload={catalog:inventory.plugins,results,contracts};
    bytes+=Buffer.byteLength(JSON.stringify(payload));
    if(countTokens)tokens+=countTokens(payload);
  }
  // Separate denominator for a valid project key without these two grants.
  let denied=0;
  for(const pluginId of [ids[0],ids[2]]){
    const query=tools(pluginId)[0].name;
    const result=await f.api(catalog+'/search',f.narrow.key,'POST',{query,pluginId,...mode},403);
    assert.equal(result.results,undefined);
    const detail=await f.api(catalog+'/'+pluginId+'/'+query,f.narrow.key,'GET',undefined,403);
    assert.equal(detail.tool,undefined);
    denied+=2;
  }
  assert.equal(f.calls.length,selected);
  for(const [id,headers] of sessions)assert.equal((await f.raw('/mcp/'+id,auth,'DELETE',undefined,headers)).status,204);
  const round=(ms:number)=>Number(ms.toFixed(2));
  const quantiles=(values:number[])=>{
    values.sort((a,b)=>a-b);
    const quantile=(p:number)=>round(values[Math.ceil(p*values.length)-1]);
    return {p50:quantile(.5),p95:quantile(.95)};
  };
  const positives=tasks.length-negative;
  return {queries:tasks.length,relevant,found,wrong,selected,complete,positives,falsePositive,negative,denied,
    ...(discovery&&{modelQueries,accepted,fallbacks}),
    recallAt3:found/relevant,wrongSelectionRate:selected?wrong/selected:null,firstPass:complete/positives,
    missedTasks,falseRecommendations,fullListMs:round(fullListMs),catalogMs:round(catalogMs),
    searchMs:quantiles(latency),searchAndDetailsMs:quantiles(withDetails),
    fullBytes:Buffer.byteLength(JSON.stringify(full)),meanSelectedBytes:Math.round(bytes/positives),
    ...(countTokens&&{fullTokens:countTokens(full),meanSelectedTokens:Math.round(tokens/positives)})};
}
