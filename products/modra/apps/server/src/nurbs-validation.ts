import type {NurbsControlPoint,NurbsCurve,NurbsSurface} from '@modra/shared';
import {z} from 'zod';
import {trimLoopsSchema,validateTrimLoops} from './brep-topology.js';

const coordinate=z.number().finite().min(-100000).max(100000);
export const nurbsControlSchema=z.strictObject({
  point:z.tuple([coordinate,coordinate,coordinate]),
  weight:z.number().finite().min(0.01).max(100)
});
const knotSchema=z.array(z.number().finite().min(-100000).max(100000)).min(4).max(40);
export const nurbsCurveSchema=z.strictObject({
  degree:z.number().int().min(1).max(5),
  knots:knotSchema,
  controls:z.array(nurbsControlSchema).min(2).max(24)
});
export const nurbsSurfaceSchema=z.strictObject({
  degreeU:z.number().int().min(1).max(5),
  degreeV:z.number().int().min(1).max(5),
  knotsU:knotSchema,knotsV:knotSchema,
  controls:z.array(z.array(nurbsControlSchema).min(2).max(16)).min(2).max(16),
  trimLoops:trimLoopsSchema.optional()
});

function checkAxis(count:number,degree:number,knots:number[],label:string):void{
  if(degree>=count)throw new Error(`${label}次数必须小于控制点数量`);
  if(knots.length!==count+degree+1)
    throw new Error(`${label}节点向量长度应为控制点数量 + 次数 + 1`);
  for(let i=1;i<knots.length;i++){
    if(knots[i]<knots[i-1])throw new Error(`${label}节点向量必须非递减`);
  }
  const start=knots[degree],end=knots[count];
  if(end-start<1e-8)throw new Error(`${label}有效参数区间不能为空`);
  for(let i=0;i<=degree;i++){
    if(knots[i]!==start||knots[count+i]!==end)
      throw new Error(`${label}当前仅支持两端夹持的节点向量`);
  }
  // Interior multiplicity <= degree avoids discontinuous positions at a knot.
  for(let i=degree+1;i<count;){
    let j=i+1;
    while(j<count&&knots[j]===knots[i])j++;
    if(j-i>degree)throw new Error(`${label}内部节点重复次数不得超过曲线次数`);
    i=j;
  }
}
function checkControls(points:NurbsControlPoint[],label:string):void{
  if(points.length<2)throw new Error(`${label}至少需要两个控制点`);
  if(!points.every(p=>p.point.every(Number.isFinite)&&Number.isFinite(p.weight)&&p.weight>0))
    throw new Error(`${label}控制点和权重必须为有效有限数，且权重大于零`);
}
export function verifyNurbsCurve(raw:NurbsCurve):void{
  const curve=nurbsCurveSchema.parse(raw);
  checkControls(curve.controls,'NURBS 曲线');
  checkAxis(curve.controls.length,curve.degree,curve.knots,'NURBS 曲线');
}
export function verifyNurbsSurface(raw:NurbsSurface):void{
  const surface=nurbsSurfaceSchema.parse(raw);
  const columns=surface.controls[0].length;
  if(surface.controls.some(row=>row.length!==columns))
    throw new Error('NURBS 曲面控制点必须构成规则 U×V 网格');
  for(const row of surface.controls)checkControls(row,'NURBS 曲面');
  checkAxis(surface.controls.length,surface.degreeU,surface.knotsU,'NURBS U 向');
  checkAxis(columns,surface.degreeV,surface.knotsV,'NURBS V 向');
  validateTrimLoops(surface);
}
