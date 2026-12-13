// Written after the hybrid ranking implementation froze at 3995de5 and
// before any native product run. These are lookups, never tool invocations.
const map=(name:string)=>'openlayers.mcp:'+name;
const model=(name:string)=>'modra.mcp:'+name;
const ppt=(name:string)=>'product.ppt:'+name;
export const productTasks=[
  {query:'当前地图中心在哪儿，缩放几级？',expected:[map('get_map_state')]},
  {query:'Which layers are on the map, from bottom to top?',expected:[map('list_layers')]},
  {query:'取这个要素的几何和修订号',expected:[map('get_feature_geometry')]},
  {query:'Calculate geodesic area for this GeoJSON polygon',expected:[map('measure')]},
  {query:'我需要把整个矢量图层存成 GeoJSON',expected:[map('export_layer_geojson')]},
  {query:'Find visible features intersecting a bounding box',expected:[map('select_by_area')]},
  {query:'Open the interactive GIS map',expected:[map('show_map')]},
  {query:'查看地图服务当前的运行状态',expected:[map('get_runtime_status')]},
  {query:'set_layer_visibility',expected:[map('set_layer_visibility')]},
  {query:'列出之前建过的所有建模项目',expected:[model('project_list')]},
  {query:'读取项目的结构、参数以及对象编号',expected:[model('project_get')]},
  {query:'有哪些现成的建筑概念模板？',expected:[model('tower_template_list')]},
  {query:'检查实体包围盒尺寸和三角面数量',expected:[model('model_inspect')]},
  {query:'想看模型的场景层级与逻辑分组',expected:[model('model_scene_hierarchy')]},
  {query:'给出模型参数和布尔操作依赖的有向图',expected:[model('model_dependency_graph')]},
  {query:'当前作品已经保存过，帮我按版本号打开旧快照',expected:[model('work_open')]},
  {query:'model_primary_status',expected:[model('model_primary_status')]},
  {query:'Create an editable PowerPoint deck with four slides',expected:[ppt('create_presentation')]},
  {query:'拿到编号和密钥了，怎么下载生成好的幻灯片？',expected:[ppt('get_presentation')]},
  {query:'把会议要点整理成可编辑的 PPTX',expected:[ppt('create_presentation')]},
  {query:'Retrieve a completed presentation as base64 with artifact ID and key',expected:[ppt('get_presentation')]},
  {query:'先列出建模项目，再查内置建筑模板',expected:[model('project_list'),model('tower_template_list')]},
  {query:'List map layers and export one vector layer as GeoJSON',expected:[map('list_layers'),map('export_layer_geojson')]},
  {query:'查模型三角面数量，然后 create a PowerPoint presentation',expected:[model('model_inspect'),ppt('create_presentation')]},
  {query:'预订一张周末的机票',expected:[]},
  {query:'给我写一首夏天的歌',expected:[]},
  {query:'Translate a scanned PDF into English',expected:[]},
  {query:'帮我把会议录音转成文字',expected:[]},
  {query:'Look up live traffic conditions between two cities',expected:[]},
  {query:'把这页幻灯片发给全体同事',expected:[]},
];
