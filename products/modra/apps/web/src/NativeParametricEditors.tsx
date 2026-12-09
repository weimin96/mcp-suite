import type {InstanceCommand,ModelCommand,ModelObject,Project} from '@modra/shared';
import {SketchEditor} from './SketchEditor';
import {PathEditor,LoftEditor} from './ParametricEditors';
import {NurbsCurveEditor,NurbsSurfaceEditor} from './NurbsEditor';
import {GeometryReferences} from './GeometryReferences';

type GeometryPatch=Extract<InstanceCommand,{op:'geometry_update'}>['patch'];
type ReferencePatch=Extract<InstanceCommand,{op:'source_update'}>['patch'];

/** v1 and v2 share the exact same parametric input components. The v2 adapter
 * maps edits to separately versioned geometry and scene-source commands, not
 * to the lossy v1 ModelCommand.update compatibility path.
 */
export function NativeParametricEditors({object,objects,project,busy,onGeometry,
  onSources,onSelectObject}:{
  object:ModelObject;objects:ModelObject[];project:Project;busy:boolean;
  onGeometry:(patch:GeometryPatch)=>void;
  onSources:(patch:ReferencePatch)=>void;
  onSelectObject:(id:string)=>void;
}){
  const updateReferences=(patch:Extract<ModelCommand,{op:'update'}>['patch'])=>{
    const change:ReferencePatch={};
    if(patch.profileRef!==undefined)change.profileRef=patch.profileRef;
    if(patch.pathRef!==undefined)change.pathRef=patch.pathRef;
    if(patch.loftRefs!==undefined)change.loftRefs=patch.loftRefs;
    if(Object.keys(change).length)onSources(change);
  };
  const holes=object.sketchHoles??[];
  const constraints=object.sketchConstraints??[];
  return <div className="native-parametric">
    <GeometryReferences project={{...project,objects}} object={object}
      disabled={busy} onUpdate={updateReferences}
      onSelectObject={onSelectObject}/>
    {object.sketch&&!object.profileRef&&<details className="native-param-section">
      <summary>截面轮廓 · {object.sketch.length} 点</summary>
      <SketchEditor points={object.sketch} holes={holes}
        constraints={constraints} disabled={busy}
        allowHoles={object.kind==='extrusion'}
        allowConstraints={object.kind==='extrusion'}
        onChange={sketch=>onGeometry({sketch})}
        onHolesChange={(sketchHoles,removedIndex)=>{
          if(removedIndex===undefined){onGeometry({sketchHoles});return;}
          const ring=removedIndex+1;
          onGeometry({sketchHoles,sketchConstraints:constraints
            .filter(item=>item.ring!==ring)
            .map(item=>item.ring>ring?{...item,ring:item.ring-1}:item)});
        }}
        onConstraintsChange={sketchConstraints=>onGeometry({sketchConstraints})}/>
    </details>}
    {object.path&&!object.pathRef&&<details className="native-param-section">
      <summary>路径控制点 · {object.path.length}</summary>
      <PathEditor points={object.path}
        minPoints={object.kind==='spline'?3:2}
        disabled={busy} onChange={path=>onGeometry({path})}/>
    </details>}
    {object.sections&&!object.loftRefs&&<details className="native-param-section">
      <summary>放样截面 · {object.sections.length}</summary>
      <LoftEditor sections={object.sections}
        disabled={busy} onChange={sections=>onGeometry({sections})}/>
    </details>}
    {object.nurbsCurve&&<details className="native-param-section">
      <summary>NURBS 曲线 · {object.nurbsCurve.controls.length} 控制点</summary>
      <NurbsCurveEditor curve={object.nurbsCurve} disabled={busy}
        onChange={nurbsCurve=>onGeometry({nurbsCurve})}/>
    </details>}
    {object.nurbsSurface&&<details className="native-param-section">
      <summary>NURBS 曲面 · {object.nurbsSurface.controls.length} × {object.nurbsSurface.controls[0].length}</summary>
      <NurbsSurfaceEditor surface={object.nurbsSurface} disabled={busy}
        onChange={nurbsSurface=>onGeometry({nurbsSurface})}/>
    </details>}
  </div>;
}
