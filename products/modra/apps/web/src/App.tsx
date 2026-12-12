import {lazy,Suspense,useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {
  Box,Check,ChevronDown,ChevronRight,ChevronUp,Clock3,Code2,Copy,Download,DraftingCompass,Eye,EyeOff,
  Building2,FileBox,FolderOpen,History,Info,Layers3,Move3D,MoreHorizontal,Pencil,Plus,RefreshCcw,Scan,
  Rotate3D,RotateCcw,Scaling,Scissors,Settings2,Shapes,Share2,Trash2,X,Link2
} from 'lucide-react';
import {
  cantonTowerDefaults,createObject,createTowerFromTemplate,placeNewObject,
  towerLayerDefaults,towerLayerKinds,towerLayerNames,towerTemplates,versionExportPath,
  type FeatureGraph,type GeometryStatus,type IfcEditOperation,type IfcEditResponse,
  type MeshResult,type ModelCommand,type ModelObject,type PrimitiveKind,type Project,
  type TowerFloorOverride,type TowerLayerKind,type TowerLayerStyle,type TowerParams,type TowerTemplateId,
  type VersionSummary,type WorkbenchSnapshot
} from '@modra/shared';
import {VersionReviewButton} from './VersionReview';
import {ShareDialog} from './ShareDialog';
import {localBooleanPreview,warmLocalBooleanPreview} from './localBooleanPreview';
import {api,downloadMeshArtifact,RevisionChangedError,type MeshArtifactFormat} from './api';
import {BooleanDialog} from './BooleanDialog';
import {SketchEditor} from './SketchEditor';
import {LoftEditor,PathEditor} from './ParametricEditors';
import {NurbsCurveEditor,NurbsSurfaceEditor} from './NurbsEditor';
import {ArrayDialog,GroupDialog} from './SceneOperations';
import {BrepShellDialog} from './BrepShellDialog';
import {GeometryReferences} from './GeometryReferences';
import {FeatureGraphPanel} from './FeatureGraphPanel';
import {NativeInstancesWorkbench} from './NativeInstancesWorkbench';
import {IfcReferencePanel} from './IfcReferencePanel';
import {ExactCadWorkbench} from './ExactCadWorkbench';

const Viewport=lazy(async()=>({default:(await import('./Viewport')).Viewport}));
type GizmoMode='translate'|'rotate'|'scale'|null;
type ModelPatch=Extract<ModelCommand,{op:'update'}>['patch'];
const selectedProjectKey='modra:active-project';
function lastOpenedProject():string|null{
  try{return window.localStorage.getItem(selectedProjectKey);}
  catch{return null;}
}
function rememberOpenedProject(id:string):void{
  try{window.localStorage.setItem(selectedProjectKey,id);}
  catch{/* Browsers that block storage can still use the in-memory selection. */}
}

const labels:Record<PrimitiveKind,string>={
  box:'立方体',cylinder:'圆柱体',cone:'圆锥体',sphere:'球体',tube:'空心圆管',torus:'圆环',
  polyline:'折线',spline:'样条曲线',nurbsCurve:'NURBS 曲线',
  nurbsSurface:'NURBS 曲面',profile:'封闭截面',
  extrusion:'草图拉伸',revolve:'旋转成型',loft:'放样',sweep:'路径扫掠',latticeTower:'建筑网架塔'
};
const kinds=Object.entries(labels) as [PrimitiveKind,string][];

const towerSections: Array<{title:string;fields:Array<[keyof TowerParams,string,number]>}>=[
  {title:'建筑高度',fields:[['bodyHeight','主体高度',1],['antennaHeight','天线高度',1]]},
  {title:'底部椭圆半径',fields:[['baseRadiusX','X 半径',0.5],['baseRadiusZ','Z 半径',0.5]]},
  {title:'腰部椭圆半径',fields:[['waistRadiusX','X 半径',0.25],['waistRadiusZ','Z 半径',0.25],['waistLevel','腰部高度比例',0.01]]},
  {title:'顶部椭圆半径',fields:[['topRadiusX','X 半径',0.5],['topRadiusZ','Z 半径',0.5]]},
  {title:'外部网架',fields:[
    ['twistDegrees','扭转角度 °',5],['columnCount','柱数',1],['ringCount','环梁数',1],
    ['columnRadius','柱半径',0.05],['ringRadius','环梁半径',0.05]
  ]},
  {title:'内部核心筒',fields:[['coreRadiusX','核心筒 X 半径',0.25],['coreRadiusZ','核心筒 Z 半径',0.25]]},
  {title:'楼层',fields:[['floorCount','楼层数',1],['floorThickness','楼板厚度',0.05],['floorRadiusRatio','楼板覆盖比例',0.01]]}
];

function IconButton({label,onClick,children,disabled,className=''}:{
  label:string;onClick:()=>void;children:React.ReactNode;disabled?:boolean;className?:string;
}){
  return <button type="button" className={`icon-button ${className}`} title={label}
    aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

function NumberField({name,value,step=1,min,max,disabled,onCommit}:{
  name:string;value:number;step?:number;min?:number;max?:number;disabled?:boolean;onCommit:(v:number)=>void;
}){
  const displayed=Math.round(value*10000)/10000;
  return <label className="number-field"><span>{name}</span>
    <input aria-label={name} type="number" defaultValue={displayed} step={step} min={min} max={max} disabled={disabled}
      onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();}}
      onBlur={e=>{
        if(!e.currentTarget.value.trim()){e.currentTarget.value=String(displayed);return;}
        const number=Number(e.currentTarget.value);
        if(!Number.isFinite(number)){e.currentTarget.value=String(displayed);return;}
        if(Math.abs(number-displayed)>0.00005){
          onCommit(number);
          e.currentTarget.value=String(displayed);
        }
      }}/>
  </label>;
}

function Inspector({project,object,revision,disabled,selectedComponent,selectedFloor,onUpdate,onDuplicate,onRemove,onSelectObject,onSelectComponent,onSelectFloor,onBoolean,onRemoveFeature,onToggleFeature,onMoveFeature}:{
  project:Project|null;object:ModelObject|null;revision:number;disabled:boolean;
  selectedComponent:TowerLayerKind|null;selectedFloor:number|null;
  onUpdate:(patch:ModelPatch)=>void;onDuplicate:()=>void;onRemove:()=>void;
  onSelectObject:(id:string)=>void;onSelectComponent:(key:TowerLayerKind)=>void;onSelectFloor:(floor:number|null)=>void;
  onBoolean:()=>void;onRemoveFeature:(featureId:string)=>void;
  onToggleFeature:(featureId:string,enabled:boolean)=>void;
  onMoveFeature:(featureId:string,direction:'up'|'down')=>void;
}){
  const scrollRef=useRef<HTMLDivElement|null>(null);
  const savedScroll=useRef(0);
  const previousObject=useRef<string|null>(null);
  useLayoutEffect(()=>{
    if(previousObject.current!==object?.id){
      savedScroll.current=0;
      previousObject.current=object?.id??null;
    }
    if(scrollRef.current)scrollRef.current.scrollTop=savedScroll.current;
  },[revision,object?.id]);
  useEffect(()=>{
    if(selectedFloor!==null)scrollRef.current?.querySelector('.tower-floor-editor')?.scrollIntoView({block:'nearest'});
  },[selectedFloor,object?.id]);
  if(!object) return <aside className="inspector"><div className="panel-title"><Settings2 size={16}/>属性</div>
    <div className="inspector-empty"><Shapes size={35}/><span>选择一个对象以编辑属性</span></div></aside>;
  const param=(key:keyof ModelObject['params'],value:number)=>
    onUpdate({params:{...object.params,[key]:value}});
  const updateTower=(key:keyof TowerParams,value:number)=>{
    if(!object.tower)return;
    if(key==='floorCount'){
      const floorCount=Math.round(value);
      const overrides=Object.fromEntries(Object.entries(object.towerFloorOverrides??{})
        .filter(([floor])=>Number(floor)<=floorCount));
      onUpdate({tower:{...object.tower,floorCount},towerFloorOverrides:overrides});
      if(selectedFloor!==null&&selectedFloor>floorCount)onSelectFloor(null);
    }else onUpdate({tower:{...object.tower,[key]:value}});
  };
  const towerStyle=(key:TowerLayerKind):TowerLayerStyle=>
    object.towerLayers?.[key]??towerLayerDefaults[key];
  const updateLayer=(key:TowerLayerKind,patch:Partial<TowerLayerStyle>)=>{
    onUpdate({towerLayers:{
      ...object.towerLayers,
      [key]:{...towerStyle(key),...patch}
    }});
  };
  const selectedFloorOverride=object.towerFloorOverrides?.[String(selectedFloor)]??{};
  const updateFloor=(patch:TowerFloorOverride)=>{
    if(selectedFloor===null)return;
    onUpdate({towerFloorOverrides:{
      ...object.towerFloorOverrides,
      [String(selectedFloor)]:{...selectedFloorOverride,...patch}
    }});
  };
  const clearFloor=()=>{
    if(selectedFloor===null)return;
    const remaining={...object.towerFloorOverrides};
    delete remaining[String(selectedFloor)];
    onUpdate({towerFloorOverrides:remaining});
  };
  const vec=(key:'position'|'rotation'|'scale',index:number,value:number)=>{
    const next=[...object[key]] as [number,number,number];next[index]=value;onUpdate({[key]:next});
  };
  const owner=project?.objects.find(item=>item.modifiers?.some(m=>m.toolId===object.id));
  const fields:([keyof ModelObject['params'],string])[]=object.kind==='box'?
    [['width','宽度'],['height','高度'],['depth','深度'],['bevel','倒角半径']]:
    object.kind==='latticeTower'?[]:
    object.kind==='extrusion'?[['height','拉伸高度']]:
    object.kind==='revolve'?[['segments','旋转精度']]:
    ['polyline','spline','profile','nurbsCurve'].includes(object.kind)?
      [['radius','显示线宽'],['segments','采样精度']]:
    object.kind==='nurbsSurface'?[['segments','曲面采样精度']]:
    ['sweep','loft'].includes(object.kind)?[]:
    object.kind==='sphere'?[['radius','半径'],['segments','精度']]:
    object.kind==='torus'?[['radius','主半径'],['innerRadius','截面半径'],['segments','精度']]:
    object.kind==='tube'?[['radius','外半径'],['innerRadius','内半径'],['height','高度'],['segments','精度']]:
    object.kind==='cone'?[['radius','底部半径'],['topRadius','顶部半径'],['height','高度'],['segments','精度']]:
    [['radius','半径'],['height','高度'],['segments','精度']];
  return <aside className="inspector">
    <div className="panel-title"><Settings2 size={16}/>属性</div>
    <div className="inspector-scroll" key={object.id+'-'+revision} ref={scrollRef}
      onScroll={event=>{savedScroll.current=event.currentTarget.scrollTop;}}>
      <div className="selected-heading">
        <div className="object-icon large"><Box size={20}/></div>
        <div className="selected-text"><strong>{object.name}</strong><span>{labels[object.kind]}</span></div>
        <IconButton label="复制对象" onClick={onDuplicate} disabled={disabled}><Copy size={16}/></IconButton>
      </div>
      {owner&&<div className="boolean-tool-owner">
        <Scissors size={15}/>
        <span>布尔工具</span>
        <button type="button" onClick={()=>onSelectObject(owner.id)}>{owner.name}</button>
      </div>}
      <div className="property-section">
        <div className="section-title">基础信息</div>
        <label className="text-field"><span>名称</span>
          <input defaultValue={object.name} aria-label="对象名称" maxLength={80} disabled={disabled}
            onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();}}
            onBlur={e=>{const v=e.currentTarget.value.trim();if(v&&v!==object.name)onUpdate({name:v});}}/>
        </label>
        <label className="text-field"><span>颜色</span>
          <input type="color" aria-label="对象颜色" defaultValue={object.color}
            onBlur={e=>{if(e.currentTarget.value!==object.color)onUpdate({color:e.currentTarget.value});}}
            disabled={disabled}/>
        </label>
      </div>
      {fields.length>0&&<div className="property-section">
        <div className="section-title">几何参数 <span>mm</span></div>
        <div className="property-fields">
          {fields.map(([key,name])=><NumberField key={key} name={name} value={object.params[key]??0}
            step={key==='segments'?1:0.5} min={key==='topRadius'||key==='bevel'?0:key==='segments'?6:0.01}
            max={key==='segments'?128:100000} disabled={disabled} onCommit={v=>param(key,v)}/>)}
        </div>
      </div>}
      {object.kind==='latticeTower'&&object.tower&&<>
        <div className="tower-scale-note">
          {towerTemplates.find(template=>template.id===(object.towerTemplate??'canton'))?.name??'参数化建筑模型'}
          {' · 概念模型 · 单位 mm'}
        </div>
        <div className="property-section">
          <div className="section-title">建筑构件 <span>{towerLayerKinds.length} 组</span></div>
          <div className="tower-layer-panel">
          {towerLayerKinds.map(key=>{
            const style=towerStyle(key);
            return <div className={`tower-layer-row ${selectedComponent===key?'active':''}`} key={key}>
              <button type="button" className="tower-layer-label" onClick={()=>onSelectComponent(key)}
                title={`选中${towerLayerNames[key]}`}>{towerLayerNames[key]}</button>
              <input aria-label={`${towerLayerNames[key]}颜色`} type="color"
                defaultValue={style.color} disabled={disabled}
                onBlur={event=>{if(event.currentTarget.value!==style.color)
                  updateLayer(key,{color:event.currentTarget.value});}}/>
              <IconButton label={`${style.visible?'隐藏':'显示'}${towerLayerNames[key]}`}
                disabled={disabled} onClick={()=>updateLayer(key,{visible:!style.visible})}>
                {style.visible?<Eye size={15}/>:<EyeOff size={15}/>}
              </IconButton>
            </div>;
          })}
          </div>
          {selectedComponent&&<div className="tower-layer-detail">
            <div className="section-title">{towerLayerNames[selectedComponent]}<span>构件属性</span></div>
            <label className="text-field tower-hex-color">
              <span>颜色</span>
              <input type="text" aria-label={`${towerLayerNames[selectedComponent]}十六进制颜色`}
                maxLength={7} defaultValue={towerStyle(selectedComponent).color} disabled={disabled}
                onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
                onBlur={event=>{
                  const value=event.currentTarget.value.trim();
                  if(/^#[0-9a-fA-F]{6}$/.test(value)&&value.toLowerCase()!==towerStyle(selectedComponent).color.toLowerCase()){
                    updateLayer(selectedComponent,{color:value.toLowerCase()});
                  }else if(!/^#[0-9a-fA-F]{6}$/.test(value)){
                    event.currentTarget.value=towerStyle(selectedComponent).color;
                  }
                }}/>
            </label>
            <NumberField name="透明度" value={towerStyle(selectedComponent).opacity} step={0.05} min={0.05} max={1}
              disabled={disabled} onCommit={opacity=>updateLayer(selectedComponent,{opacity})}/>
            {project&&towerStyle(selectedComponent).visible&&<a className="tower-export-link"
              href={`/api/projects/${project.id}/export?format=glb&objectId=${object.id}&component=${selectedComponent}`}
              download><Download size={14}/>单独导出 {towerLayerNames[selectedComponent]} GLB</a>}
          </div>}
          {selectedComponent==='floors'&&object.tower&&<div className="tower-floor-editor" key={selectedFloor??'none'}>
            <div className="section-title">独立楼层 <span>F1–F{object.tower.floorCount??72}</span></div>
            <label className="tower-floor-selector"><span>当前楼层</span>
              <select aria-label="选择建筑楼层" value={selectedFloor??''}
                onChange={event=>onSelectFloor(Number(event.currentTarget.value))}>
                <option value="" disabled>选择楼层</option>
                {Array.from({length:object.tower.floorCount??72},(_,i)=><option key={i+1} value={i+1}>F{i+1}</option>)}
              </select>
            </label>
            {selectedFloor!==null&&selectedFloor<=(object.tower.floorCount??72)&&<>
              <label className="tower-floor-toggle">
                <span>显示 F{selectedFloor} 楼板</span>
                <input aria-label={`F${selectedFloor} 可见`} type="checkbox" checked={selectedFloorOverride.visible!==false}
                  disabled={disabled} onChange={event=>updateFloor({visible:event.currentTarget.checked})}/>
              </label>
              <NumberField name="标高偏移 mm" value={selectedFloorOverride.offset??0} step={0.1}
                disabled={disabled} onCommit={offset=>updateFloor({offset})}/>
              <NumberField name="楼板厚度 mm" value={selectedFloorOverride.thickness??object.tower.floorThickness??0.42}
                step={0.05} min={0.1} max={3} disabled={disabled} onCommit={thickness=>updateFloor({thickness})}/>
              <NumberField name="覆盖比例" value={selectedFloorOverride.radiusRatio??object.tower.floorRadiusRatio??0.8}
                step={0.01} min={0.4} max={0.95} disabled={disabled}
                onCommit={radiusRatio=>updateFloor({radiusRatio})}/>
              <label className="text-field tower-hex-color">
                <span>楼板颜色</span>
                <input aria-label={`F${selectedFloor} 颜色`} maxLength={7} type="text"
                  defaultValue={selectedFloorOverride.color??towerStyle('floors').color} disabled={disabled}
                  onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
                  onBlur={event=>{
                    const value=event.currentTarget.value.trim();
                    if(/^#[0-9a-fA-F]{6}$/.test(value)&&value.toLowerCase()!==(selectedFloorOverride.color??towerStyle('floors').color).toLowerCase()){
                      updateFloor({color:value.toLowerCase()});
                    }else if(!/^#[0-9a-fA-F]{6}$/.test(value))event.currentTarget.value=selectedFloorOverride.color??towerStyle('floors').color;
                  }}/>
              </label>
              <NumberField name="楼板透明度" value={selectedFloorOverride.opacity??towerStyle('floors').opacity}
                step={0.05} min={0.05} max={1} disabled={disabled}
                onCommit={opacity=>updateFloor({opacity})}/>
              <div className="tower-floor-actions">
                <button type="button" onClick={clearFloor} disabled={disabled||!Object.keys(selectedFloorOverride).length}>恢复楼层默认值</button>
                {project&&selectedFloorOverride.visible!==false&&towerStyle('floors').visible&&<a
                  href={`/api/projects/${project.id}/export?format=glb&objectId=${object.id}&component=floors&floor=${selectedFloor}`}
                  download><Download size={14}/>导出 F{selectedFloor} GLB</a>}
              </div>
            </>}
          </div>}
        </div>
        {towerSections.map(section=><div className="property-section" key={section.title}>
          <div className="section-title">{section.title}<span>参数化</span></div>
          <div className="property-fields">
            {section.fields.map(([key,label,step])=><NumberField key={key} name={label}
              value={object.tower![key]??cantonTowerDefaults()[key]??0} step={step} disabled={disabled}
              onCommit={value=>updateTower(key,value)}/>)}
          </div>
        </div>)}
      </>}
      {project&&<GeometryReferences project={project} object={object} disabled={disabled}
        onUpdate={onUpdate} onSelectObject={onSelectObject}/>}
      {object.sketch&&!object.profileRef&&<div className="property-section">
        <div className="section-title">截面轮廓<span>{object.sketch.length} 个点</span></div>
        <SketchEditor points={object.sketch} holes={object.sketchHoles??[]}
          constraints={object.sketchConstraints??[]} disabled={disabled}
          allowHoles={object.kind==='extrusion'} allowConstraints={object.kind==='extrusion'}
          onChange={sketch=>onUpdate({sketch})}
          onHolesChange={(sketchHoles,removedIndex)=>{
            if(removedIndex===undefined){onUpdate({sketchHoles});return;}
            const oldRing=removedIndex+1;
            const sketchConstraints=(object.sketchConstraints??[])
              .filter(c=>c.ring!==oldRing)
              .map(c=>c.ring>oldRing?{...c,ring:c.ring-1}:c);
            onUpdate({sketchHoles,sketchConstraints});
          }}
          onConstraintsChange={sketchConstraints=>onUpdate({sketchConstraints})}/>
      </div>}
      {object.path&&!object.pathRef&&<div className="property-section">
        <div className="section-title">路径控制点<span>{object.path.length} 个</span></div>
        <PathEditor points={object.path} disabled={disabled}
          minPoints={object.kind==='spline'?3:2} onChange={path=>onUpdate({path})}/>
      </div>}
      {object.sections&&!object.loftRefs&&<div className="property-section">
        <div className="section-title">放样截面<span>{object.sections.length} 组</span></div>
        <LoftEditor sections={object.sections} disabled={disabled}
          onChange={sections=>onUpdate({sections})}/>
      </div>}
      {object.nurbsCurve&&<div className="property-section">
        <div className="section-title">NURBS 曲线控制网<span>{object.nurbsCurve.controls.length} 个控制点</span></div>
        <NurbsCurveEditor curve={object.nurbsCurve} disabled={disabled}
          onChange={nurbsCurve=>onUpdate({nurbsCurve})}/>
      </div>}
      {object.nurbsSurface&&<div className="property-section">
        <div className="section-title">NURBS 曲面控制网<span>
          {object.nurbsSurface.controls.length} × {object.nurbsSurface.controls[0].length}
        </span></div>
        <NurbsSurfaceEditor surface={object.nurbsSurface} disabled={disabled}
          onChange={nurbsSurface=>onUpdate({nurbsSurface})}/>
      </div>}
      {([['position','位置','mm'],['rotation','旋转','°'],['scale','缩放','×']] as const).map(([key,label,unit])=>
        <div className="property-section" key={key}>
          <div className="section-title">{label}<span>{unit}</span></div>
          <div className="vector-fields">{(['X','Y','Z'] as const).map((axis,i)=>
            <NumberField key={axis} name={axis} value={object[key][i]}
              step={key==='scale'?0.1:1} disabled={disabled} onCommit={v=>vec(key,i,v)}/>)}
          </div>
        </div>
      )}
      {!owner&&!['latticeTower','nurbsCurve','nurbsSurface'].includes(object.kind)&&<div className="property-section">
        <div className="section-title">布尔特征<span>{object.modifiers?.length??0}</span></div>
        {(object.modifiers??[]).map((feature,index)=>{
          const tool=project?.objects.find(item=>item.id===feature.toolId);
          return <div className={'modifier-row'+(feature.enabled===false?' feature-disabled':'')} key={feature.id}>
            <span className="modifier-operation">{feature.operation==='subtract'?'差集':feature.operation==='union'?'并集':'交集'}</span>
            <button type="button" className="modifier-tool" onClick={()=>onSelectObject(feature.toolId)}>
              {tool?.name??'工具不存在'}
            </button>
            <div className="modifier-controls">
              <IconButton label={feature.enabled===false?'启用布尔特征':'停用布尔特征'}
                onClick={()=>onToggleFeature(feature.id,feature.enabled===false)} disabled={disabled}>
                {feature.enabled===false?<EyeOff size={14}/>:<Eye size={14}/>}
              </IconButton>
              <IconButton label="上移布尔特征" onClick={()=>onMoveFeature(feature.id,'up')}
                disabled={disabled||index===0}><ChevronUp size={14}/></IconButton>
              <IconButton label="下移布尔特征" onClick={()=>onMoveFeature(feature.id,'down')}
                disabled={disabled||index===(object.modifiers?.length??1)-1}><ChevronDown size={14}/></IconButton>
            </div>
            <IconButton label="移除布尔特征" onClick={()=>onRemoveFeature(feature.id)} disabled={disabled}><X size={15}/></IconButton>
          </div>;
        })}
        <button type="button" className="property-add" onClick={onBoolean} disabled={disabled}>
          <Plus size={15}/>添加布尔特征
        </button>
      </div>}
      <button className="danger-action" onClick={onRemove} disabled={disabled}><Trash2 size={15}/>删除对象</button>
    </div>
  </aside>;
}

export function App(){
  const [projects,setProjects]=useState<Project[]>([]);
  const [project,setProject]=useState<Project|null>(null);
  const [mesh,setMesh]=useState<MeshResult|null>(null);
  const [selectedId,setSelectedId]=useState<string|null>(null);
  const [selectedComponent,setSelectedComponent]=useState<TowerLayerKind|null>(null);
  const [selectedFloor,setSelectedFloor]=useState<number|null>(null);
  const [expandedFloors,setExpandedFloors]=useState<Set<string>>(()=>new Set());
  const [versions,setVersions]=useState<VersionSummary[]>([]);
  const [featureGraph,setFeatureGraph]=useState<FeatureGraph|null>(null);
  const [panel,setPanel]=useState<'objects'|'features'|'history'>('objects');
  const [addOpen,setAddOpen]=useState(false);
  const [mcpOpen,setMcpOpen]=useState(false);
  const [shareOpen,setShareOpen]=useState(false);
  const [nativeWorkbenchOpen,setNativeWorkbenchOpen]=useState(false);
  const [exactCadOpen,setExactCadOpen]=useState(false);
  const [ifcRefId,setIfcRefId]=useState<string|null>(null);
  const [ifcMeshes,setIfcMeshes]=useState<Array<{id:string;name:string;mesh:MeshResult}>>([]);
  const [ifcBusy,setIfcBusy]=useState(false);
  const [ifcMeshError,setIfcMeshError]=useState('');
  const ifcInput=useRef<HTMLInputElement|null>(null);
  const [primaryFormat,setPrimaryFormat]=useState<'v1'|'v2'>('v1');
  const [exportOpen,setExportOpen]=useState(false);
  const [artifactBusy,setArtifactBusy]=useState(false);
  const [projectMenuOpen,setProjectMenuOpen]=useState(false);
  const [editingName,setEditingName]=useState(false);
  const [booleanOpen,setBooleanOpen]=useState(false);
  const [arrayOpen,setArrayOpen]=useState(false);
  const [groupOpen,setGroupOpen]=useState(false);
  const [shellOpen,setShellOpen]=useState(false);
  const [pendingPreview,setPendingPreview]=useState<Awaited<ReturnType<typeof api.preview>>|null>(null);
  const [localPreview,setLocalPreview]=useState<MeshResult|null>(null);
  const localPreviewRequest=useRef<AbortController|null>(null);
  useEffect(()=>{
    if(booleanOpen)warmLocalBooleanPreview();
  },[booleanOpen]);
  useEffect(()=>()=>localPreviewRequest.current?.abort(),[]);
  const [ghostMesh,setGhostMesh]=useState<MeshResult|null>(null);
  const [geometryStatus,setGeometryStatus]=useState<GeometryStatus|null>(null);
  const [qualityOpen,setQualityOpen]=useState(false);
  const [gizmoMode,setGizmoMode]=useState<GizmoMode>(null);
  const [fitToken,setFitToken]=useState(0);
  const [busy,setBusy]=useState(false);
  const [nativeBusy,setNativeBusy]=useState(false);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [modelRead,setModelRead]=useState<{pending:boolean;saved:boolean;error?:string}|null>(null);
  const downloadArtifact=async(format:MeshArtifactFormat)=>{
    if(!project||modelRead||artifactBusy)return;
    setExportOpen(false);
    setError('');
    setArtifactBusy(true);
    try{await downloadMeshArtifact(project,primaryFormat,format);}
    catch(error){setError((error as Error).message);}
    finally{setArtifactBusy(false);}
  };
  const artifactMenuItems=([
    ['3mf','3MF','3D 打印网格'],['png','PNG','四视图'],['svg','SVG','正视工程图']
  ] as const).map(([format,label,detail])=>
    <button key={format} type="button" disabled={Boolean(modelRead)||artifactBusy}
      onClick={()=>void downloadArtifact(format)}>{label}<span>{detail}</span></button>);
  const [meshError,setMeshError]=useState<{message:string;revisionChanged:boolean}|null>(null);
  const [listError,setListError]=useState('');
  const [inspectorOpen,setInspectorOpen]=useState(window.innerWidth>900);
  const [authRequired,setAuthRequired]=useState(false);
  const [nativeMode,setNativeMode]=useState(false);
  const [authToken,setAuthToken]=useState('');
  const active=useRef<string|null>(null);
  // Project ID alone cannot distinguish overlapping refreshes of the same
  // document (e.g. an SSE update racing with a user-initiated reload).
  const openGeneration=useRef(0);
  const current=useRef<Project|null>(null);
  const primaryRef=useRef<'v1'|'v2'>('v1');
  const modelPending=useRef(false);
  const writing=useRef(false);
  const listGeneration=useRef(0);
  const meshGeneration=useRef(0);
  const headRevision=useRef(0);
  const editDisabled=busy||modelRead!==null;
  const displayProject=pendingPreview?.project??(primaryFormat==='v1'&&modelRead&&!current.current?null:project);
  const displayMesh=pendingPreview?.mesh??localPreview??mesh;
  const selected=displayProject?.objects.find(o=>o.id===selectedId)??null;
  const selectedIfcReference=displayProject?.ifcReferences?.find(reference=>
    reference.id===ifcRefId)??null;
  const usedTools=new Set(displayProject?.objects.flatMap(o=>o.modifiers?.map(m=>m.toolId)??[])??[]);
  const memberGroup=new Map(displayProject?.groups?.flatMap(group=>group.objectIds.map(id=>[id,group.name] as const))??[]);
  const owner=displayProject?.objects.find(o=>o.modifiers?.some(m=>m.toolId===selectedId));
  const booleanTarget=owner??selected;
  const chooseObject=(id:string|null,component:TowerLayerKind|null=null,floor:number|null=null)=>{
    setSelectedId(id);
    setIfcRefId(null);
    setSelectedComponent(id?component:null);
    setSelectedFloor(id&&component==='floors'?floor:null);
    if(id&&window.innerWidth<=900)setInspectorOpen(true);
  };
  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      if(primaryRef.current==='v2'||nativeWorkbenchOpen)return;
      const active=event.target as HTMLElement|null;
      if(active?.closest('input,textarea,select,[contenteditable="true"]')||
        event.ctrlKey||event.metaKey||event.altKey)return;
      if(event.key==='f'||event.key==='F'){setFitToken(n=>n+1);return;}
      if(!selectedId)return;
      if(event.key==='g'||event.key==='G')setGizmoMode('translate');
      if(event.key==='r'||event.key==='R')setGizmoMode('rotate');
      if(event.key==='s'||event.key==='S')setGizmoMode('scale');
      if(event.key==='Escape')setGizmoMode(null);
    };
    window.addEventListener('keydown',keydown);
    return()=>window.removeEventListener('keydown',keydown);
  },[selectedId,nativeWorkbenchOpen]);
  useEffect(()=>{
    const resize=()=>{if(window.innerWidth>900)setInspectorOpen(true);};
    window.addEventListener('resize',resize);
    return()=>window.removeEventListener('resize',resize);
  },[]);

  const reloadList=useCallback(async()=>{
    const generation=++listGeneration.current;
    try{
      const items=await api.list();
      if(listGeneration.current!==generation)return;
      setProjects(items);setListError('');
      return items;
    }catch(error){
      if(listGeneration.current===generation)setListError((error as Error).message);
    }
  },[]);
  // One revision-bound snapshot replaces the previous multi-endpoint assembly.
  // A 409 means the caller's revision is stale, so the read is retried on the
  // authoritative head instead of stitching another endpoint's version.
  const readSnapshot=useCallback(async(id:string,revision?:number):Promise<WorkbenchSnapshot>=>{
    for(let attempt=0;attempt<3;attempt++){
      try{return await api.workbench(id,revision);}
      catch(error){
        if(!(error instanceof RevisionChangedError))throw error;
        revision=undefined;
      }
    }
    throw new Error('项目版本持续变化，无法取得一致的模型快照');
  },[]);
  // The mesh is the only expensive projection, so it is read after the snapshot
  // is applied and only accepted while the project, the open generation and the
  // snapshot revision are all still the same.
  const meshRevision=useRef<number|null>(null);
  const loadMesh=useCallback((id:string,revision:number,generation:number)=>{
    const request=++meshGeneration.current;
    const isCurrent=()=>active.current===id&&openGeneration.current===generation&&
      meshGeneration.current===request&&primaryRef.current==='v1'&&current.current?.revision===revision;
    void api.mesh(id,revision).then(result=>{
      if(!isCurrent())return;
      meshRevision.current=revision;
      setMesh(result);setMeshError(null);
    }).catch(error=>{
      if(isCurrent())setMeshError({message:(error as Error).message,revisionChanged:error instanceof RevisionChangedError});
    });
  },[]);
  const applyWorkbench=useCallback((snapshot:WorkbenchSnapshot,generation:number,resetSelection:boolean)=>{
    const id=snapshot.projectId;
    if(active.current!==id||openGeneration.current!==generation)return false;
    const previousFormat=primaryRef.current;
    if(previousFormat===snapshot.format&&snapshot.revision<headRevision.current)return false;
    headRevision.current=snapshot.revision;
    setPrimaryFormat(snapshot.format);primaryRef.current=snapshot.format;
    if(resetSelection||previousFormat!==snapshot.format)setNativeWorkbenchOpen(false);
    setProject(snapshot.project);current.current=snapshot.project;
    rememberOpenedProject(id);
    setMeshError(null);
    if(snapshot.format==='v2'){
      // The native workbench owns its own revision-bound reads (render plan,
      // scene hierarchy, history); no legacy projection is read or reused.
      if(meshRevision.current!==null)setMesh(null);
      meshRevision.current=null;
      setVersions([]);setGeometryStatus(null);setFeatureGraph(null);
      return true;
    }
    setVersions(snapshot.versions??[]);
    setGeometryStatus(snapshot.geometryStatus);
    setFeatureGraph(snapshot.featureGraph);
    if(resetSelection){
      setSelectedId(snapshot.project.objects[0]?.id??null);
      setSelectedComponent(null);setSelectedFloor(null);
    }
    if(meshRevision.current!==snapshot.revision){
      // Keep the mesh of the previous revision of this same project visible
      // until the revision-bound one arrives, exactly like the old atomic
      // refresh. It is only a display fallback: `meshRevision` never advances
      // until the new mesh was read for this snapshot revision, and a project
      // or format switch has already cleared it above.
      loadMesh(id,snapshot.revision,generation);
    }
    return true;
  },[loadMesh]);
  const openProject=useCallback(async(id:string,resetSelection=true,revision?:number,saved=false)=>{
    const switching=active.current!==id;
    active.current=id;
    const generation=++openGeneration.current;
    localPreviewRequest.current?.abort();
    setLocalPreview(null);
    const isCurrent=()=>active.current===id&&openGeneration.current===generation;
    modelPending.current=true;
    setModelRead(previous=>({pending:true,saved:saved||(!switching&&Boolean(previous?.saved))}));
    if(switching){
      headRevision.current=saved?revision??0:0;
      setLoading(true);
      setProject(null);current.current=null;
      setMesh(null);meshRevision.current=null;setMeshError(null);setNativeWorkbenchOpen(false);
      setPendingPreview(null);setGhostMesh(null);setShareOpen(false);setBooleanOpen(false);
      setExactCadOpen(false);
      setIfcRefId(null);setIfcMeshes([]);setIfcMeshError('');
    }
    if(resetSelection){setProjectMenuOpen(false);setExportOpen(false);setQualityOpen(false);}
    try{
      const snapshot=await readSnapshot(id,revision);
      if(!isCurrent())return;
      if(!applyWorkbench(snapshot,generation,resetSelection))
        throw new Error('读取的模型版本早于已确认的版本');
      modelPending.current=false;
      setModelRead(null);
      setPendingPreview(previous=>previous&&(snapshot.format!=='v1'||
        previous.baseRevision!==snapshot.revision)?null:previous);
    }catch(error){
      if(!isCurrent())return;
      if((error as Error).message==='需要认证')setAuthRequired(true);
      else setModelRead(previous=>({pending:false,saved:Boolean(previous?.saved),error:(error as Error).message}));
    }finally{
      if(isCurrent())setLoading(false);
    }
  },[applyWorkbench,readSnapshot]);
  const refreshProject=useCallback((id:string,resetSelection=false,revision?:number,saved=false)=>{
    void openProject(id,resetSelection,revision,saved);
    void reloadList();
  },[openProject,reloadList]);
  const primaryChanged=(id:string,head:{format:'v1'|'v2';revision:number})=>{
    if(active.current!==id)return;
    const changed=primaryRef.current!==head.format;
    headRevision.current=changed?head.revision:Math.max(head.revision,headRevision.current);
    primaryRef.current=head.format;setPrimaryFormat(head.format);
    setPendingPreview(null);setNativeWorkbenchOpen(false);setBooleanOpen(false);setExactCadOpen(false);
    if(changed){
      current.current=null;
      setMesh(null);meshRevision.current=null;setMeshError(null);
      setVersions([]);setFeatureGraph(null);setGeometryStatus(null);setQualityOpen(false);
    }
    refreshProject(id,changed,headRevision.current,true);
  };
  const nativeCommitted=(id:string,revision:number,name:string)=>{
    if(active.current!==id||primaryRef.current!=='v2'||revision<headRevision.current)return;
    headRevision.current=revision;
    if(current.current){
      const next={...current.current,revision,name};
      current.current=next;setProject(next);
    }
    refreshProject(id,false,revision,true);
    void reloadList();
  };
  useEffect(()=>{
    let cancelled=false;
    (async()=>{
      try{
        const health=await fetch('/api/health',{cache:'no-store'});
        if(!health.ok)throw new Error('无法读取服务状态');
        const mode=(await health.json()).management==='native';
        if(cancelled)return;
        setNativeMode(mode);
        let items=await api.list();
        if(!items.length){await api.create('我的第一个模型');items=await api.list();}
        if(cancelled)return;
        setProjects(items);
        const previous=lastOpenedProject();
        await openProject(items.find(item=>item.id===previous)?.id??items[0].id);
      }catch(e){if(!cancelled){
        if((e as Error).message==='需要认证')setAuthRequired(true);
        else setError((e as Error).message);
      }}
      finally{if(!cancelled)setLoading(false);}
    })();
    return()=>{cancelled=true;active.current=null;openGeneration.current++;listGeneration.current++;};
  },[openProject]);

  useEffect(()=>{
    if(!project)return;
    const id=project.id;
    const events=new EventSource(`/api/projects/${id}/events`);
    events.addEventListener('revision',(event)=>{
      const data=JSON.parse((event as MessageEvent).data) as {revision:number;format?:'v1'|'v2'};
      if((data.format&&data.format!==primaryRef.current||
        data.revision>headRevision.current)&&active.current===id){
        refreshProject(id);
      }
    });
    return()=>events.close();
  },[project?.id,refreshProject]);
  useEffect(()=>{
    if(!displayProject||!selectedId||!usedTools.has(selectedId)){
      setGhostMesh(null);return;
    }
    // Preview-only tools have not yet been persisted; their editable ghost
    // becomes available immediately after the preview is committed.
    if(pendingPreview&&!project?.objects.some(o=>o.id===selectedId)){
      setGhostMesh(null);return;
    }
    let valid=true;
    void api.objectMesh(displayProject.id,selectedId).then(result=>{
      if(valid)setGhostMesh(result);
    }).catch(error=>{
      if(valid){setGhostMesh(null);setError((error as Error).message);}
    });
    return()=>{valid=false;};
  },[project?.id,project?.revision,selectedId,pendingPreview?.previewId]);
  // Reference overlays are read as real per-source tessellations against the
  // exact project revision. They are never merged into the native MeshResult,
  // so object selection, quality checks and exports keep their v1 semantics.
  useEffect(()=>{
    if(!project||!project.ifcReferences?.length){
      setIfcMeshes([]);setIfcMeshError('');return;
    }
    const id=project.id,revision=project.revision,items=project.ifcReferences;
    let cancelled=false;
    setIfcMeshes([]);setIfcMeshError('');
    void Promise.all(items.map(async reference=>{
      try{
        const mesh=await api.ifcReferenceMesh(id,reference.id,revision);
        return {id:reference.id,name:reference.fileName,mesh};
      }catch{return null;}
    })).then(results=>{
      if(cancelled)return;
      const loaded=results.filter((item):item is {id:string;name:string;mesh:MeshResult}=>item!==null);
      if(loaded.length!==items.length)setIfcMeshError('部分 IFC 参考模型网格读取失败，可刷新后重试');
      setIfcMeshes(loaded);
    });
    return()=>{cancelled=true;};
  },[project?.id,project?.revision,primaryFormat]);
  useEffect(()=>{
    if(!ifcRefId)return;
    if(!displayProject?.ifcReferences?.some(reference=>reference.id===ifcRefId))setIfcRefId(null);
  },[displayProject?.id,displayProject?.revision,ifcRefId]);

  const writeLegacy=useCallback(async(item:Project,write:()=>Promise<Project>,{
    resetSelection=false,previewId
  }:{resetSelection?:boolean;previewId?:string}={})=>{
    writing.current=true;
    setBusy(true);setError('');
    try{
      const next=await write();
      if(active.current!==item.id||primaryRef.current!=='v1')return false;
      if(previewId)setPendingPreview(previous=>previous?.previewId===previewId?null:previous);
      if(next.revision>=headRevision.current){
        headRevision.current=next.revision;
        current.current=next;setProject(next);
        if(resetSelection){
          setSelectedId(next.objects[0]?.id??null);setSelectedComponent(null);setSelectedFloor(null);
        }
      }
      refreshProject(item.id,resetSelection,headRevision.current,true);
      return true;
    }catch(error){
      if(active.current!==item.id)return false;
      setError((error as Error).message);
      if(error instanceof RevisionChangedError||(error as Error).message.includes('版本')){
        if(previewId)setPendingPreview(previous=>previous?.previewId===previewId?null:previous);
        refreshProject(item.id);
      }
      return false;
    }finally{writing.current=false;setBusy(false);}
  },[refreshProject]);
  const importIfc=async(file:File)=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||nativeBusy)return;
    if(file.size>32*1024*1024){setError('IFC 文件超过 32 MiB 上限');return;}
    writing.current=true;setIfcBusy(true);setBusy(true);setError('');
    try{
      const result=await api.ifcImport(item.id,item.revision,file.name,await file.arrayBuffer());
      if(active.current!==item.id)return;
      headRevision.current=Math.max(headRevision.current,result.revision);
      refreshProject(item.id,false,result.revision,true);
    }catch(error){
      if(active.current!==item.id)return;
      setError((error as Error).message);
      if(error instanceof RevisionChangedError||(error as Error).message.includes('版本'))
        refreshProject(item.id);
    }finally{writing.current=false;setIfcBusy(false);setBusy(false);}
  };
  const removeIfcReference=async(referenceId:string)=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||nativeBusy)return;
    if(!window.confirm('从当前项目移除该 IFC 参考模型？历史版本和原始文件仍会保留。'))return;
    writing.current=true;setIfcBusy(true);setBusy(true);setError('');
    try{
      const result=await api.ifcRemove(item.id,item.revision,referenceId);
      if(active.current!==item.id)return;
      if(ifcRefId===referenceId)setIfcRefId(null);
      headRevision.current=Math.max(headRevision.current,result.revision);
      refreshProject(item.id,false,result.revision,true);
    }catch(error){
      if(active.current!==item.id)return;
      setError((error as Error).message);
      if(error instanceof RevisionChangedError||(error as Error).message.includes('版本'))
        refreshProject(item.id);
    }finally{writing.current=false;setIfcBusy(false);setBusy(false);}
  };
  const editIfcReference=useCallback(async(referenceId:string,operations:IfcEditOperation[]):
    Promise<IfcEditResponse>=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||nativeBusy)
      throw new Error('当前状态不允许编辑 IFC 参考模型');
    writing.current=true;setIfcBusy(true);setBusy(true);
    try{
      const result=await api.ifcEdit(item.id,referenceId,item.revision,operations);
      if(active.current===item.id){
        headRevision.current=Math.max(headRevision.current,result.revision);
        refreshProject(item.id,false,result.revision,true);
      }
      return result;
    }catch(error){
      if(active.current===item.id&&(error instanceof RevisionChangedError||
        (error as Error).message.includes('版本')))refreshProject(item.id);
      throw error;
    }finally{writing.current=false;setIfcBusy(false);setBusy(false);}
  },[pendingPreview,refreshProject,nativeBusy]);
  const command=useCallback(async(commands:ModelCommand[])=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||primaryRef.current!=='v1')return false;
    return writeLegacy(item,()=>api.commit(item.id,item.revision,commands));
  },[pendingPreview,writeLegacy]);
  const openBoolean=()=>{setError('');setBooleanOpen(true);};
  const closeBoolean=()=>{setError('');setBooleanOpen(false);};
  const previewBoolean=async(commands:ModelCommand[])=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||primaryRef.current!=='v1')return;
    const generation=openGeneration.current;
    const request=new AbortController();
    localPreviewRequest.current=request;
    const isCurrent=()=>!request.signal.aborted&&active.current===item.id&&
      current.current?.revision===item.revision&&headRevision.current===item.revision&&
      openGeneration.current===generation&&primaryRef.current==='v1';
    writing.current=true;
    setBusy(true);setError('');
    void localBooleanPreview(item,commands,request.signal).then(result=>{
      if(result&&isCurrent())setLocalPreview(result);
    }).catch(()=>{}); // The concurrent server request supplies the authoritative result.
    try{
      const preview=await api.preview(item.id,item.revision,commands);
      if(!isCurrent()||preview.baseRevision!==item.revision||preview.project.id!==item.id){
        void api.cancelPreview(item.id,preview.previewId).catch(()=>{});
        return;
      }
      setPendingPreview(preview);
      setBooleanOpen(false);
      const target=commands.find(c=>c.op==='add_boolean');
      if(target&&target.op==='add_boolean')chooseObject(target.targetId);
    }catch(error){if(isCurrent())setError((error as Error).message);}
    finally{
      request.abort();
      localPreviewRequest.current=null;
      setLocalPreview(null);
      writing.current=false;setBusy(false);
    }
  };
  const confirmPreview=async()=>{
    if(!project||!pendingPreview||writing.current||modelPending.current||primaryRef.current!=='v1')return;
    await writeLegacy(project,()=>api.commitPreview(project.id,pendingPreview.baseRevision,pendingPreview.previewId),
      {previewId:pendingPreview.previewId});
  };
  const cancelPreview=()=>{
    if(pendingPreview&&project){
      void api.cancelPreview(project.id,pendingPreview.previewId).catch(error=>
        setError((error as Error).message)
      );
    }
    setPendingPreview(null);
  };
  const update=(patch:ModelPatch)=>{if(selected)void command([{op:'update',id:selected.id,patch}]);};
  const add=(kind:PrimitiveKind)=>{
    const item=placeNewObject(createObject(kind),project?.objects.length??0);
    setAddOpen(false);
    void command([{op:'add',object:item}]).then(ok=>{if(ok)chooseObject(item.id);});
  };
  const addTemplate=(template:TowerTemplateId)=>{
    const item=placeNewObject(createTowerFromTemplate(template),project?.objects.length??0);
    setAddOpen(false);
    void command([{op:'add',object:item}]).then(ok=>{if(ok)chooseObject(item.id);});
  };
  const duplicate=()=>{
    if(!selected)return;
    const newId=crypto.randomUUID();
    void command([{op:'duplicate',id:selected.id,newId}]).then(ok=>{
      if(ok)chooseObject(newId);
    });
  };
  const removeFeature=(featureId:string)=>{
    if(selected)void command([{op:'remove_boolean',targetId:selected.id,featureId}]);
  };
  const toggleFeature=(featureId:string,enabled:boolean)=>{
    if(selected)void command([{op:'set_boolean_enabled',
      targetId:selected.id,featureId,enabled}]);
  };
  const moveFeature=(featureId:string,direction:'up'|'down')=>{
    if(selected)void command([{op:'move_boolean_feature',
      targetId:selected.id,featureId,direction}]);
  };
  const remove=()=>{
    if(!selected)return;
    void command([{op:'remove',id:selected.id}]).then(ok=>{
      if(ok)chooseObject(null);
    });
  };
  const create=async(name='未命名项目')=>{
    if(writing.current)return;
    writing.current=true;
    setBusy(true);setError('');
    try{
      const next=await api.create(name);
      setProjects(previous=>[...previous,next]);
      refreshProject(next.id,true,next.revision,true);
      primaryRef.current='v1';setPrimaryFormat('v1');
      current.current=next;setProject(next);setPanel('objects');
    }catch(e){setError((e as Error).message);}
    finally{writing.current=false;setBusy(false);}
  };
  const removeProject=async()=>{
    if(!project||writing.current||nativeBusy||!window.confirm(`确定删除“${project.name}”及其全部历史版本？此操作无法撤销。`))return;
    writing.current=true;
    setBusy(true);setError('');
    try{
      await api.remove(project.id);
      active.current=null;openGeneration.current++;
      current.current=null;setProject(null);setProjectMenuOpen(false);setNativeWorkbenchOpen(false);
      setExactCadOpen(false);
      setModelRead(null);setMesh(null);setMeshError(null);meshRevision.current=null;
      setPendingPreview(null);setGhostMesh(null);setFeatureGraph(null);setVersions([]);setGeometryStatus(null);
      setIfcRefId(null);setIfcMeshes([]);setIfcMeshError('');
      setProjects(previous=>previous.filter(item=>item.id!==project.id));
      const items=await reloadList();
      if(items?.length)void openProject(items[0].id);
      else if(items){writing.current=false;await create('我的第一个模型');}
    }catch(e){setError((e as Error).message);}
    finally{writing.current=false;setBusy(false);}
  };
  const restore=async(targetRevision:number)=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||primaryRef.current!=='v1'||targetRevision===item.revision)return;
    await writeLegacy(item,()=>api.restore(item.id,item.revision,targetRevision),{resetSelection:true});
  };
  const travel=useCallback(async(direction:'undo'|'redo')=>{
    const item=current.current;
    if(!item||writing.current||modelPending.current||pendingPreview||primaryRef.current!=='v1')return;
    await writeLegacy(item,()=>api[direction](item.id,item.revision));
  },[pendingPreview,writeLegacy]);
  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      if(primaryRef.current==='v2'||nativeWorkbenchOpen)return;
      if(!(event.metaKey||event.ctrlKey)||event.altKey||event.key.toLowerCase()!=='z'||
        (event.target as HTMLElement|null)?.closest('input,textarea,select,[contenteditable="true"]'))return;
      event.preventDefault();
      void travel(event.shiftKey?'redo':'undo');
    };
    window.addEventListener('keydown',keydown);
    return()=>window.removeEventListener('keydown',keydown);
  },[travel,nativeWorkbenchOpen]);
  const mcpUrl=window.location.port==='3210'
    ?`${window.location.protocol}//${window.location.hostname}:3211/mcp`
    :new URL('/mcp',window.location.href).toString();

  if(authRequired)return <div className="auth-screen"><form className="auth-panel" onSubmit={async e=>{
    e.preventDefault();setError('');
    try{await api.login(authToken);window.location.reload();}
    catch(err){setError((err as Error).message);}
  }}>
    <div className="brand"><div className="brand-symbol"><Box size={21}/></div>Modra</div>
    <h1>连接工作空间</h1>
    <label>访问密钥<input type="password" autoFocus value={authToken} required
      onChange={e=>setAuthToken(e.target.value)} placeholder="输入服务访问密钥"/></label>
    {error&&<p role="alert" className="auth-error">{error}</p>}
    <button className="primary-button" type="submit">进入工作台</button>
  </form></div>;

  const ifcReferenceControls=<div style={{padding:'0 9px 10px',borderBottom:'1px solid #334254',marginBottom:'9px'}}>
            <div style={{display:'flex',alignItems:'center',gap:7,color:'#9bb1c6',fontSize:12}}>
              <FileBox size={14}/><span>IFC 参考模型</span>
              <span style={{marginLeft:'auto',color:'#7990a5'}}>{displayProject?.ifcReferences?.length??0}</span>
              <button type="button" className="icon-button" title="导入 IFC4 参考模型"
                aria-label="导入 IFC4 参考模型" disabled={(primaryFormat==='v1'?editDisabled:loading||busy||nativeBusy)||ifcBusy||Boolean(pendingPreview)}
                onClick={()=>ifcInput.current?.click()}><Plus size={14}/></button>
            </div>
            {displayProject?.ifcReferences?.map(reference=>
              <button type="button" key={reference.id} title={reference.fileName}
                onClick={()=>{setIfcRefId(reference.id);if(window.innerWidth<=900)setInspectorOpen(true);}}
                style={{display:'flex',alignItems:'center',gap:7,width:'100%',border:0,textAlign:'left',
                  background:reference.id===ifcRefId?'#2a3f53':'transparent',borderRadius:6,cursor:'pointer',
                  color:reference.id===ifcRefId?'#f2f8ff':'#b8cadb',fontSize:12,padding:'6px 4px'}}>
                <FileBox size={13}/>
                <span style={{overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                  {reference.fileName}</span>
                <span style={{marginLeft:'auto',color:'#7990a5'}}>{reference.counts.elements}</span>
              </button>)}
            <input ref={ifcInput} type="file" accept=".ifc,application/x-step" style={{display:'none'}}
              onChange={event=>{
                const file=event.currentTarget.files?.[0];
                event.currentTarget.value='';
                if(file)void importIfc(file);
              }}/>
          </div>;
  return <div className="app-shell">
    <header className="topbar">
      <div className="brand"><div className="brand-symbol"><Box size={19} strokeWidth={2.1}/></div><span>Modra</span></div>
      <div className="header-divider"/>
      <div className="breadcrumb"><FolderOpen size={15}/>
        {primaryFormat==='v2'?<span className="native-crumb-name">{project?.name??'项目'}</span>:
        editingName&&project?
          <input className="project-name-input" defaultValue={project.name} autoFocus maxLength={120}
            onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();if(e.key==='Escape'){setEditingName(false);}}}
            onBlur={e=>{const name=e.currentTarget.value.trim();setEditingName(false);
              if(name&&name!==project.name)void command([{op:'rename_project',name}]);}}/>
          :<button className="project-name-button" title="重命名项目" disabled={editDisabled||!project}
            onClick={()=>setEditingName(true)}>
            <span className="crumb-truncate">{displayProject?.name??'项目'}</span><Pencil size={12}/>
          </button>}
        <ChevronRight size={14} className="subtle"/>
        <span className="breadcrumb-current">{primaryFormat==='v2'?'原生建模':'编辑器'}</span>
      </div>
      <div className={`header-actions ${primaryFormat==='v2'?'native-header-actions':''}`}>
        {primaryFormat==='v2'?<>
          <div className="native-topbar-controls">
            <select aria-label="切换项目" className="native-topbar-project"
              value={project?.id??''} disabled={loading||busy||nativeBusy||Boolean(pendingPreview)}
              onChange={event=>void openProject(event.target.value).catch(e=>
                setError((e as Error).message))}>
              {projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <IconButton label="新建项目" onClick={()=>void create()}
              disabled={loading||busy||nativeBusy}>
              <Plus size={17}/>
            </IconButton>
            <div className="menu-anchor">
              <IconButton label="项目操作" onClick={()=>setProjectMenuOpen(value=>!value)}>
                <MoreHorizontal size={17}/>
              </IconButton>
              {projectMenuOpen&&<div className="project-menu native-project-menu">
                <button type="button" onClick={()=>{
                  setProjectMenuOpen(false);
                  const input=document.querySelector<HTMLInputElement>(
                    '.native-integrated .native-project-name');
                  input?.focus();input?.select();
                }}><Pencil size={15}/>重命名</button>
                <button type="button" className="destructive" disabled={loading||busy||nativeBusy}
                  onClick={()=>void removeProject()}><Trash2 size={15}/>删除项目</button>
              </div>}
            </div>
          </div>
          <IconButton label="精确 CAD 特征" onClick={()=>setExactCadOpen(true)} disabled={loading||busy||nativeBusy||!project}><DraftingCompass size={17}/></IconButton>
          {!nativeMode&&<IconButton label="分享当前版本" onClick={()=>setShareOpen(true)}
            disabled={loading||!project||nativeBusy||Boolean(project?.ifcReferences?.length)}>
            <Share2 size={18}/>
          </IconButton>}
          {!nativeMode&&<IconButton label="MCP 连接" onClick={()=>setMcpOpen(true)}>
            <Code2 size={18}/>
          </IconButton>}
          <div className="menu-anchor">
            <button type="button" className="primary-button native-topbar-export"
              disabled={loading||!project||nativeBusy||artifactBusy} aria-expanded={exportOpen}
              aria-label="导出" onClick={()=>setExportOpen(value=>!value)}>
              <Download size={16}/><span>导出</span><ChevronDown size={14}/>
            </button>
            {exportOpen&&<div className="popup export-popup">
              {(['glb','obj','stl'] as const).map(format=>
                <a key={format}
                  href={`/api/projects/${project?.id}/export?format=${format}`}
                  download onClick={()=>setExportOpen(false)}>
                  {format.toUpperCase()}
                  <span>{format==='glb'?'通用 3D 模型':format==='stl'?'3D 打印':'网格数据'}</span>
                </a>)}
              {artifactMenuItems}
            </div>}
          </div>
        </>:<>
        <span className="save-state"><span className={`status-dot ${busy?'processing':''}`}/>
          {busy?'正在计算':pendingPreview?'待确认预览':project?'已保存':'未打开项目'}
        </span>
        <div className="menu-anchor">
          <button type="button" className="quality-trigger" aria-expanded={qualityOpen}
            aria-label="几何质量" onClick={()=>{setQualityOpen(value=>!value);setExportOpen(false);}}
            disabled={!project}>
            <Scan size={16}/>
            <span>质量检查</span>
            {geometryStatus?.quality.issues.length? <span className="quality-count">
              {geometryStatus.quality.issues.length}</span>:null}
          </button>
          {qualityOpen&&geometryStatus&&<div className="popup quality-popup">
            <div className="quality-heading">
              <strong>网格质量</strong>
              <button type="button" aria-label="关闭质量检查" onClick={()=>setQualityOpen(false)}><X size={15}/></button>
            </div>
            <div className="quality-summary">
              <div><strong>{geometryStatus.quality.triangles.toLocaleString()}</strong><span>三角面</span></div>
              <div><strong>{geometryStatus.quality.boundaryEdges}</strong><span>开放边</span></div>
              <div><strong>{geometryStatus.quality.nonManifoldEdges}</strong><span>非流形边</span></div>
              <div><strong>{geometryStatus.quality.degenerateTriangles}</strong><span>退化面</span></div>
              <div><strong>{geometryStatus.quality.selfIntersections}</strong><span>自交对</span></div>
            </div>
            {!geometryStatus.quality.selfIntersectionComplete&&<div className="quality-partial">
              自交检查达到计算预算，报告仅包含已检测的部分结果
            </div>}
            <div className="quality-cache-summary">
              <span>网格复用 {geometryStatus.cache.hits} 次</span>
              <span>生成 {geometryStatus.cache.misses} 次</span>
            </div>
            {geometryStatus.quality.issues.length?
              <div className="quality-issue-list">{geometryStatus.quality.issues.map((issue,index)=>
                <button type="button" key={index} onClick={()=>{
                  chooseObject(issue.objectId,issue.component??null,issue.floor??null);
                  setQualityOpen(false);
                }}>
                  <span className={`quality-issue-severity ${issue.severity}`}>{issue.severity==='error'?'错误':'提示'}</span>
                  <span><strong>{issue.objectName}</strong><small>{issue.description} · {issue.count}
                    {issue.trianglePairs?.length? `（三角面 ${issue.trianglePairs[0][0]} / ${issue.trianglePairs[0][1]}）`:''}
                  </small></span>
                  <ChevronRight size={14}/>
                </button>)}</div>:
              <div className="quality-clean"><Check size={15}/>未发现网格拓扑异常</div>}
          </div>}
        </div>
        <IconButton label="撤销 (⌘Z)" onClick={()=>void travel('undo')}
          disabled={editDisabled||Boolean(pendingPreview)||!project||(
            project.undoStack?project.undoStack.length===0:project.revision<=1)}>
          <RotateCcw size={16}/>
        </IconButton>
        <IconButton label="重做 (⌘⇧Z)" onClick={()=>void travel('redo')}
          disabled={editDisabled||Boolean(pendingPreview)||!project?.redoStack?.length}>
          <RefreshCcw size={16}/>
        </IconButton>
        <div className="header-divider"/>
        <button type="button" className="quality-trigger"
          onClick={()=>setNativeWorkbenchOpen(true)} disabled={!project||editDisabled||Boolean(pendingPreview)}>
          <Link2 size={16}/>共享实例
        </button>
        {!nativeMode&&<button type="button" className="quality-trigger" title={
          project?.ifcReferences?.length?'包含 IFC 参考模型的项目暂不支持匿名分享':undefined}
          onClick={()=>setShareOpen(true)} disabled={!project||editDisabled||Boolean(pendingPreview)||
            Boolean(project.ifcReferences?.length)}>
          <Share2 size={16}/>分享
        </button>}
        {!nativeMode&&<IconButton label="MCP 连接" onClick={()=>setMcpOpen(true)}><Code2 size={18}/></IconButton>}
        <div className="menu-anchor">
          <button className="primary-button" onClick={()=>setExportOpen(!exportOpen)} disabled={!project||Boolean(pendingPreview)||artifactBusy}>
            <Download size={16}/>导出<ChevronDown size={14}/>
          </button>
          {exportOpen&&<div className="popup export-popup">
            {(['glb','obj','stl'] as const).map(format=>
              <a key={format} href={`/api/projects/${project?.id}/export?format=${format}`}
                download onClick={()=>setExportOpen(false)}>{format.toUpperCase()}<span>{format==='glb'?'通用 3D 模型':format==='stl'?'3D 打印':'网格数据'}</span></a>)}
            {artifactMenuItems}
          </div>}
        </div>
        </>}
      </div>
    </header>
    {modelRead?.saved&&modelRead.pending&&<div className="projection-status" role="status">已保存 · 正在更新模型…</div>}
    {modelRead?.error&&<div className="projection-status native-error" role="alert">
      <span>{modelRead.saved?'已保存，':''}模型刷新失败：{modelRead.error}</span>
      <button type="button" onClick={()=>active.current&&void openProject(active.current,!current.current)}>重试模型刷新</button>
    </div>}
    {meshError&&<div className="projection-status native-error" role="alert">
      <span>视口网格刷新失败：{meshError.message}{meshRevision.current!==null?`（当前显示 v${meshRevision.current}）`:''}</span>
      <button type="button" disabled={modelRead!==null} onClick={()=>{
        if(!project)return;
        if(meshError.revisionChanged)void openProject(project.id,false);
        else loadMesh(project.id,project.revision,openGeneration.current);
      }}>重试网格刷新</button>
    </div>}
    {ifcMeshError&&<div className="projection-status native-error" role="alert">
      <span>{ifcMeshError}</span>
      <button type="button" disabled={modelRead!==null} onClick={()=>{
        if(project)refreshProject(project.id,false,project.revision,true);
      }}>重试参考网格</button>
    </div>}
    {listError&&<div className="projection-status native-error" role="alert">
      <span>项目列表刷新失败：{listError}</span>
      <button type="button" onClick={()=>void reloadList().then(items=>{
        if(active.current===null&&items){
          if(items.length)void openProject(items[0].id);
          else void create('我的第一个模型');
        }
      })}>重试列表刷新</button>
    </div>}
    {loading?<div className="workspace-loading" role="status" aria-live="polite">
      正在打开建模项目…
    </div>:primaryFormat==='v2'&&project?
      <NativeInstancesWorkbench key={project.id} projectId={project.id}
        presentation="workspace" onBusyChange={setNativeBusy}
        externalBusy={busy} referenceMeshes={ifcMeshes} referenceControls={ifcReferenceControls}
        referencePanel={selectedIfcReference?<><button type="button" onClick={()=>setIfcRefId(null)}>返回实例属性</button>
          <IfcReferencePanel key={selectedIfcReference.id} projectId={project.id} revision={project.revision}
            reference={selectedIfcReference} disabled={busy||nativeBusy||ifcBusy}
            onRemove={referenceId=>void removeIfcReference(referenceId)}
            onEdit={operations=>editIfcReference(selectedIfcReference.id,operations)}/></>:null}
        onCommitted={(revision,name)=>nativeCommitted(project.id,revision,name)}
        onPrimaryChanged={head=>primaryChanged(project.id,head)}/>:
    <div className="workspace">
      <aside className="left-panel">
        <div className="project-switcher">
          <div className="sidebar-caption">工作空间</div>
          <select aria-label="切换项目" value={project?.id??''} disabled={busy||Boolean(pendingPreview)}
            onChange={e=>{void openProject(e.target.value);}}>
            {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <IconButton label="新建项目" onClick={()=>void create()} disabled={busy||Boolean(pendingPreview)}><Plus size={17}/></IconButton>
          <IconButton label="项目操作" onClick={()=>setProjectMenuOpen(v=>!v)}><MoreHorizontal size={17}/></IconButton>
          {projectMenuOpen&&<div className="project-menu">
            <button disabled={editDisabled||!project} onClick={()=>{setProjectMenuOpen(false);setEditingName(true);}}>
              <Pencil size={15}/>重命名</button>
            <button className="destructive" onClick={()=>void removeProject()}><Trash2 size={15}/>删除项目</button>
          </div>}
        </div>
        <div className="sidebar-tabs">
          <button className={panel==='objects'?'active':''} onClick={()=>setPanel('objects')}><Layers3 size={16}/>对象</button>
          <button className={panel==='features'?'active':''} onClick={()=>setPanel('features')}><Link2 size={16}/>特征</button>
          <button className={panel==='history'?'active':''} onClick={()=>setPanel('history')}><History size={16}/>历史</button>
        </div>
        {panel==='objects'?<div className="tree-content">
          {ifcReferenceControls}
          <div className="tree-heading"><span>场景集合</span>
            <button className="tree-group-action" type="button" disabled={editDisabled||Boolean(pendingPreview)}
              onClick={()=>setGroupOpen(true)}><Layers3 size={14}/>分组 ({displayProject?.groups?.length??0})</button>
            <span>{displayProject?.objects.length??0}</span>
          </div>
          {displayProject&&<div className="brep-shell-sidebar">
            <button type="button" onClick={()=>setShellOpen(true)}
              disabled={editDisabled||Boolean(pendingPreview)}>
              <Layers3 size={14}/>B-rep 壳体
              <span>{displayProject.brepShells?.length??0}</span>
              <Plus size={13}/>
            </button>
          </div>}
          {displayProject?.objects.filter(object=>!usedTools.has(object.id)).map(object=>
            <div className="tree-group" key={object.id}>
              <div className={`tree-object ${selectedId===object.id&&!selectedComponent?'selected':''}`}>
                <button className="object-name" onClick={()=>chooseObject(object.id)}>
                  <span className="object-icon"><Box size={15}/></span><span title={object.name}>{object.name}</span>
                  {memberGroup.get(object.id)&&<span className="tree-group-mark">{memberGroup.get(object.id)}</span>}
                </button>
                <IconButton label={object.visible?'隐藏对象':'显示对象'} onClick={()=>
                  void command([{op:'update',id:object.id,patch:{visible:!object.visible}}])}
                  disabled={editDisabled||Boolean(pendingPreview)}>
                  {object.visible?<Eye size={14}/>:<EyeOff size={14}/>}
                </IconButton>
              </div>
              {[
                ...(object.profileRef?[{id:object.profileRef,label:'截面'}]:[]),
                ...(object.pathRef?[{id:object.pathRef,label:'路径'}]:[]),
                ...(object.loftRefs?.map((ref,index)=>({id:ref.profileId,label:`截面 ${index+1}`}))??[])
              ].map((link,index)=>{
                const source=displayProject.objects.find(item=>item.id===link.id);
                return <button key={index} type="button" className="tree-reference"
                  title={`编辑${link.label}：${source?.name??link.id}`}
                  onClick={()=>chooseObject(link.id)}>
                  <Link2 size={12}/><span>{link.label}</span><span>{source?.name??'源对象不存在'}</span>
                </button>;
              })}
              {object.kind==='latticeTower'&&towerLayerKinds.map(key=>{
                const style=object.towerLayers?.[key]??towerLayerDefaults[key];
                const open=expandedFloors.has(object.id);
                return <div className="tree-component-wrapper" key={key}>
                  <div className={`tree-object tree-component ${selectedId===object.id&&selectedComponent===key&&selectedFloor===null?'selected':''}`}>
                    {key==='floors'&&<button type="button" className="tower-floor-expand" aria-label={open?'折叠楼层':'展开楼层'}
                      onClick={()=>setExpandedFloors(previous=>{
                        const next=new Set(previous);
                        if(next.has(object.id))next.delete(object.id);else next.add(object.id);
                        return next;
                      })}>{open?<ChevronDown size={13}/>:<ChevronRight size={13}/>}</button>}
                    <button type="button" className="object-name"
                      onClick={()=>chooseObject(object.id,key)}>
                      <span className="tower-layer-dot" style={{backgroundColor:style.color}}/>
                      <span>{towerLayerNames[key]}{key==='floors'?` (${object.tower?.floorCount??72})`:''}</span>
                    </button>
                    <IconButton label={`${style.visible?'隐藏':'显示'}${towerLayerNames[key]}`}
                      disabled={editDisabled||Boolean(pendingPreview)}
                      onClick={()=>void command([{op:'update',id:object.id,patch:{
                        towerLayers:{...object.towerLayers,[key]:{...style,visible:!style.visible}}
                      }}])}>
                      {style.visible?<Eye size={14}/>:<EyeOff size={14}/>}
                    </IconButton>
                  </div>
                  {key==='floors'&&open&&<div className="tower-floor-tree">
                    {Array.from({length:object.tower?.floorCount??72},(_,index)=>{
                      const floor=index+1;
                      const override=object.towerFloorOverrides?.[String(floor)]??{};
                      const visible=override.visible!==false;
                      return <div className={`tree-object tree-floor ${selectedId===object.id&&selectedComponent==='floors'&&selectedFloor===floor?'selected':''}`}
                        key={floor}>
                        <button type="button" className="object-name"
                          onClick={()=>chooseObject(object.id,'floors',floor)}>
                          <span className="tower-floor-mark">F{floor}</span>
                          <span>{Object.keys(override).length?'自定义楼层':'楼层板'}</span>
                        </button>
                        <IconButton label={`${visible?'隐藏':'显示'} F${floor} 楼层`} disabled={editDisabled||Boolean(pendingPreview)}
                          onClick={()=>void command([{op:'update',id:object.id,patch:{
                            towerFloorOverrides:{...object.towerFloorOverrides,
                              [String(floor)]:{...override,visible:!visible}}
                          }}])}>
                          {visible?<Eye size={14}/>:<EyeOff size={14}/>}
                        </IconButton>
                      </div>;
                    })}
                  </div>}
                </div>;
              })}
              {object.modifiers?.map(feature=>{
                const tool=displayProject.objects.find(item=>item.id===feature.toolId);
                if(!tool)return null;
                return <div key={feature.id} className={`tree-object tree-tool ${selectedId===tool.id?'selected':''}`}>
                  <button className="object-name" onClick={()=>chooseObject(tool.id)}>
                    <span className="object-icon"><Scissors size={14}/></span>
                    <span title={tool.name}>{tool.name}</span>
                  </button>
            <span className="tree-tool-badge">{feature.enabled===false?'停用 · ':''}{feature.operation==='subtract'?'差集':feature.operation==='union'?'并集':'交集'}</span>
                </div>;
              })}
            </div>)}
          {displayProject?.objects.length===0&&<div className="sidebar-empty">当前没有对象</div>}
        </div>:panel==='features'?<FeatureGraphPanel graph={featureGraph}
          selectedId={selectedId} onSelect={id=>chooseObject(id)}
          onOpenShell={()=>setShellOpen(true)} previewing={Boolean(pendingPreview)}/>
        :<div className="history-content">
          {versions.map(v=><div className="version-row" key={v.revision}>
            <div className="version-number">v{v.revision}</div>
            <div className="version-details"><strong>{v.source==='mcp'?'MCP 更新':v.source==='restore'?'版本恢复':v.source==='undo'?'撤销':v.source==='redo'?'重做':v.source==='create'?'项目创建':v.source==='ifc-import'?'IFC 参考导入':v.source==='ifc-reference-remove'?'IFC 参考移除':v.source==='ifc-reference-edit'?'IFC 语义编辑':'手动编辑'}</strong>
              <span>{new Date(v.updatedAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} · {v.objectCount} 个对象</span>
            </div>
            {project&&<a className="icon-button" download title={`导出 v${v.revision} GLB`} aria-label={`导出 v${v.revision} GLB`}
              href={versionExportPath(project.id,v.revision,'glb',{source:'v1'})}><Download size={15}/></a>}
            {project&&<VersionReviewButton key={project.id} projectId={project.id} store={{source:'v1'}} revision={v.revision} head={project.revision}/>}
            {v.revision!==project?.revision&&<IconButton label={`恢复到 v${v.revision}`} onClick={()=>void restore(v.revision)} disabled={editDisabled}><RotateCcw size={15}/></IconButton>}
          </div>)}
        </div>}
        <div className="sidebar-bottom">
          <button className="add-main" onClick={()=>setAddOpen(!addOpen)} disabled={editDisabled||Boolean(pendingPreview)}>
            <Plus size={17}/>添加几何体<ChevronDown size={15}/>
          </button>
          {addOpen&&<div className="add-menu">
            <div className="add-menu-title">基础几何</div>
            {kinds.filter(([kind])=>['box','cylinder','cone','sphere','tube','torus'].includes(kind)).map(([kind,label])=>
              <button key={kind} disabled={editDisabled} onClick={()=>add(kind)}><Box size={16}/>{label}</button>)}
            <div className="add-menu-title add-menu-divider">曲线与成型</div>
            {kinds.filter(([kind])=>['polyline','spline','nurbsCurve','nurbsSurface','profile','extrusion','revolve','loft','sweep'].includes(kind)).map(([kind,label])=>
              <button key={kind} disabled={editDisabled} onClick={()=>add(kind)}><Shapes size={16}/>{label}</button>)}
            <div className="add-menu-title add-menu-divider">建筑模板</div>
            {towerTemplates.map(template=><button type="button" className="tower-template-option"
              key={template.id} onClick={()=>addTemplate(template.id)}>
              <Building2 size={17}/>
              <span><strong>{template.name}</strong><small>{template.description}</small></span>
            </button>)}
          </div>}
        </div>
      </aside>
      <main className="stage">
        <div className="stage-toolbar">
          <div className="toolbar-group"><span className="toolbar-label">透视视图</span><ChevronDown size={13}/></div>
          <span className="toolbar-separator"/>
          <IconButton label="重新加载模型" onClick={()=>project&&void openProject(project.id,false)}><RefreshCcw size={16}/></IconButton>
          <IconButton label="布尔运算" onClick={openBoolean}
            disabled={!booleanTarget||['latticeTower','nurbsCurve','nurbsSurface'].includes(booleanTarget.kind)||editDisabled||Boolean(pendingPreview)}><Scissors size={17}/></IconButton>
          <IconButton label="精确 CAD 特征" onClick={()=>setExactCadOpen(true)}
            disabled={!project||editDisabled||Boolean(pendingPreview)}><DraftingCompass size={17}/></IconButton>
          <IconButton label="阵列复制" onClick={()=>setArrayOpen(true)}
            disabled={!selected||editDisabled||Boolean(pendingPreview)}><Layers3 size={17}/></IconButton>
          <IconButton label="聚焦整个模型 (F)" onClick={()=>setFitToken(n=>n+1)}><Scan size={17}/></IconButton>
          <IconButton label="移动选中对象 (G)" onClick={()=>setGizmoMode(v=>v==='translate'?null:'translate')}
            className={gizmoMode==='translate'?'tool-active':''} disabled={!selectedId||editDisabled||Boolean(pendingPreview)}><Move3D size={17}/></IconButton>
          <IconButton label="旋转选中对象 (R)" onClick={()=>setGizmoMode(v=>v==='rotate'?null:'rotate')}
            className={gizmoMode==='rotate'?'tool-active':''} disabled={!selectedId||editDisabled||Boolean(pendingPreview)||Boolean(selected?.modifiers?.length)}><Rotate3D size={17}/></IconButton>
          <IconButton label="缩放选中对象 (S)" onClick={()=>setGizmoMode(v=>v==='scale'?null:'scale')}
            className={gizmoMode==='scale'?'tool-active':''} disabled={!selectedId||editDisabled||Boolean(pendingPreview)||Boolean(selected?.modifiers?.length)}><Scaling size={17}/></IconButton>
          <div className="mobile-inspector-toggle"><IconButton label={inspectorOpen?'收起属性':'打开属性'} onClick={()=>setInspectorOpen(v=>!v)}><Settings2 size={17}/></IconButton></div>
          <div className="toolbar-spacer"/>
          <span className="toolbar-hint">左键选择 · 拖拽旋转 · 滚轮缩放</span>
        </div>
        <div className="viewport-wrap">
          <Suspense fallback={<div className="overlay-message">正在加载三维视口…</div>}>
            <Viewport mesh={displayMesh} ghostMesh={ghostMesh} objects={displayProject?.objects??[]}
              selectedId={selectedId} selectedComponent={selectedComponent} selectedFloor={selectedFloor}
              mode={!editDisabled&&!pendingPreview?gizmoMode:null}
              projectId={displayProject?.id??''} fitToken={fitToken}
              onSelect={chooseObject} onTransform={(id,patch)=>void command([{op:'update',id,patch}])}
              referenceMeshes={ifcMeshes}/>
          </Suspense>
          {localPreview&&!pendingPreview&&<div className="preview-actions" role="status">
            <div className="preview-label">本地 WASM 预览 · 等待服务端确认</div>
          </div>}
          {pendingPreview&&<div className="preview-actions">
            <div className="preview-label">预览变更 · 未保存</div>
            <button type="button" className="secondary-action" onClick={cancelPreview} disabled={busy}>取消</button>
            <button type="button" className="primary-button" onClick={()=>void confirmPreview()} disabled={editDisabled}>
              <Check size={16}/>{busy?'提交中…':'应用变更'}
            </button>
          </div>}
          {!loading&&!project&&<div className="overlay-message"><strong>无法加载工作空间</strong><button onClick={()=>window.location.reload()}>重新连接</button></div>}
          {loading&&<div className="overlay-message">正在加载项目…</div>}
          {!loading&&displayProject?.objects.length===0&&!displayProject?.ifcReferences?.length&&<div className="empty-model"><FileBox size={34}/><strong>空场景</strong><button disabled={editDisabled} onClick={()=>add('box')}>添加立方体</button></div>}
          <div className="viewport-badge">WORLD · mm</div>
        </div>
        <div className="stage-status">
          <div><span className="live-marker"/>{displayMesh?.parts.length??0} 个可见网格</div>
          <span className="status-divider"/>
          <span>{displayMesh?.triangles.toLocaleString()??0} 个三角面</span>
          {primaryFormat==='v1'&&ifcMeshes.length>0&&<>
            <span className="status-divider"/>
            <span>IFC 参考 {ifcMeshes.reduce((total,reference)=>total+reference.mesh.triangles,0).toLocaleString()} 个三角面</span>
          </>}
          <div className="stage-status-right"><Clock3 size={13}/>v{project?.revision??'-'}<span className="status-divider"/>Rust Kernel</div>
        </div>
      </main>
      <div className={`inspector-container ${inspectorOpen?'inspector-open':''}`}>
        <div className="inspector-close"><IconButton label="收起属性面板" onClick={()=>setInspectorOpen(false)}><X size={17}/></IconButton></div>
        {selectedIfcReference?<IfcReferencePanel key={selectedIfcReference.id}
          projectId={displayProject!.id} revision={project?.revision??0}
          reference={selectedIfcReference}
          disabled={editDisabled||Boolean(pendingPreview)||ifcBusy}
          onRemove={referenceId=>void removeIfcReference(referenceId)}
          onEdit={operations=>editIfcReference(selectedIfcReference.id,operations)}/>:
        <Inspector project={displayProject} object={selected} revision={project?.revision??0}
          selectedComponent={selectedComponent} selectedFloor={selectedFloor}
          disabled={editDisabled||Boolean(pendingPreview)}
          onUpdate={update} onDuplicate={duplicate} onRemove={remove}
          onSelectObject={chooseObject} onSelectComponent={key=>selected&&chooseObject(selected.id,key)}
          onSelectFloor={floor=>selected&&chooseObject(selected.id,'floors',floor)}
          onBoolean={openBoolean} onRemoveFeature={removeFeature}
          onToggleFeature={toggleFeature} onMoveFeature={moveFeature}/>}
      </div>
    </div>}
    {error&&!booleanOpen&&<div role="alert" className="error-toast"><Info size={17}/><span>{error}</span>
      <IconButton label="关闭错误" onClick={()=>setError('')}><X size={16}/></IconButton></div>}
    {nativeWorkbenchOpen&&primaryFormat==='v1'&&project&&<NativeInstancesWorkbench key={project.id}
      projectId={project.id} onClose={()=>setNativeWorkbenchOpen(false)}
      onPrimaryChanged={head=>primaryChanged(project.id,head)}/>}
    {booleanOpen&&primaryFormat==='v1'&&project&&booleanTarget&&<BooleanDialog project={project} target={booleanTarget}
      onClose={closeBoolean} onPreview={previewBoolean} loading={editDisabled} hidden={Boolean(localPreview)} error={error}/>}
    {arrayOpen&&selected&&<ArrayDialog object={selected} loading={editDisabled} onClose={()=>setArrayOpen(false)}
      onApply={(count,offset)=>void command([{op:'array',id:selected.id,count,offset}])
        .then(ok=>{if(ok)setArrayOpen(false);})}/>}
    {groupOpen&&project&&<GroupDialog project={project} loading={editDisabled}
      onClose={()=>setGroupOpen(false)}
      onCreate={(name,objectIds)=>void command([{op:'group_create',id:crypto.randomUUID(),name,objectIds}])
        .then(ok=>{if(ok)setGroupOpen(false);})}
      onMove={(id,offset)=>void command([{op:'group_move',id,offset}])
        .then(ok=>{if(ok)setGroupOpen(false);})}
      onRemove={id=>void command([{op:'group_remove',id}])
        .then(ok=>{if(ok)setGroupOpen(false);})}/>}
    {shellOpen&&project&&<BrepShellDialog project={project}
      busy={editDisabled} onClose={()=>setShellOpen(false)} onCommands={command}
      onSelectObject={id=>{chooseObject(id);setShellOpen(false);}}/>}
    {shareOpen&&project&&<ShareDialog projectId={project.id} revision={project.revision}
      onClose={()=>setShareOpen(false)}/>}
    {exactCadOpen&&project&&<ExactCadWorkbench key={project.id}
      projectId={project.id} projectRevision={project.revision}
      onClose={()=>setExactCadOpen(false)}
      onRevisionChanged={revision=>{
        if(active.current!==project.id)return;
        headRevision.current=Math.max(headRevision.current,revision);
        refreshProject(project.id,false,revision,true);
      }}/>}
    {mcpOpen&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setMcpOpen(false);}}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="MCP 连接">
        <div className="modal-header"><div><h2>连接 MCP</h2><p>让外部 AI 客户端操作当前工作空间</p></div>
          <IconButton label="关闭" onClick={()=>setMcpOpen(false)}><X size={18}/></IconButton></div>
        <div className="modal-body">
          <span className="field-label">Streamable HTTP 地址</span>
          <div className="copy-field"><code>{mcpUrl}</code>
            <IconButton label="复制 MCP 地址" onClick={()=>void navigator.clipboard.writeText(mcpUrl)}><Copy size={16}/></IconButton>
          </div>
          <span className="field-label">客户端配置</span>
          <pre>{JSON.stringify({mcpServers:{'modra':{type:'http',url:mcpUrl,
            headers:{Authorization:'Bearer <平台 API Key>'}}}},null,2)}</pre>
          <div className="mcp-capabilities"><Check size={16}/>支持项目读取、建模预览、提交、检查和 GLB / OBJ / STL 导出</div>
          <div className="mcp-admin-links">
            <a className="mcp-admin-link" href="/admin/monitor">运行监控</a>
            <a className="mcp-admin-link" href="/admin/keys">管理 API Keys</a>
          </div>
        </div>
      </div>
    </div>}
  </div>;
}
