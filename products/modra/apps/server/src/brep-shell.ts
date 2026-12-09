import type {BrepShell,BrepShellMeshStats,BrepShellTopology,BrepSewReport,Project} from '@modra/shared';
import {conformalBrepShellMesh,meshFor,sampleBrepBoundaries} from './kernel.js';
import {analyzeSewing} from './brep-sewing.js';
import {buildShellTopology} from './brep-shell-topology.js';
import {validateShellGeometry} from './brep-shell-validation.js';

function shellTopology(project:Project,shell:BrepShell){
  const {samples,sourceEdgeCount,virtualCuts}=
    sampleBrepBoundaries(project,shell.objectIds,shell.tolerance);
  const initial=analyzeSewing(shell,project.revision,samples);
  const topology=buildShellTopology(shell,project.revision,samples,initial);
  return {topology,initial,sourceEdgeCount,virtualCuts};
}

export function inspectShell(project:Project,shellId:string):
  {report:BrepSewReport;topology:BrepShellTopology}{
  const shell=project.brepShells?.find(item=>item.id===shellId);
  if(!shell)throw new Error('B-rep 壳体不存在');
  const {topology,initial,sourceEdgeCount,virtualCuts}=shellTopology(project,shell);
  const validation=validateShellGeometry(project,topology,shell.tolerance);
  const closedCandidate=topology.metrics.closed;
  const status=!topology.metrics.manifold||validation.classification==='invalid_shell'?
    'invalid':closedCandidate?'closed_candidate':'open';
  const report:BrepSewReport={
    ...initial,sourceEdgeCount,virtualCuts,
    closedCandidate,status,topology:topology.metrics,validation
  };
  return {report,topology};
}

/** Assemble a *separate* mesh export from the sewn face graph. The original
 * project parts (and all NURBS parameters) remain unchanged. Fail closed if
 * edge matching, actual triangle incidence, volume or intersection checks do
 * not support a watertight, positively oriented mesh candidate.
 */
export function prepareShellMesh(project:Project,shellId:string){
  const shell=project.brepShells?.find(item=>item.id===shellId);
  if(!shell)throw new Error('B-rep 壳体不存在');
  // The export mesh is verified independently below. Do not duplicate a
  // source-mesh validation pass that cannot certify the new tessellation.
  const {topology}=shellTopology(project,shell);
  if(!topology.metrics.closed||!topology.metrics.manifold)
    throw new Error('B-rep 壳体拓扑未封闭或不是流形，禁止导出为封闭网格');
  const members=new Set(shell.objectIds);
  const objects=project.objects.filter(object=>members.has(object.id))
    .map(object=>({...object,visible:true,modifiers:[]}));
  if(objects.length!==members.size)throw new Error('B-rep 壳体曲面引用不完整');
  const base=meshFor({...project,objects});
  // Zero/negative orientation volume cannot be remedied by increasing the
  // mesh density. Fail before costly adaptive refinement on coincident
  // double-sided sheets; leave other approximate source warnings to the
  // independently checked parametric output mesh.
  const sourceValidation=validateShellGeometry(project,topology,shell.tolerance,base);
  if(sourceValidation.signedVolumeMm3!==null&&
     sourceValidation.volumeThresholdMm3!==null&&
     sourceValidation.signedVolumeMm3<=sourceValidation.volumeThresholdMm3){
    throw new Error('封闭壳体网格修复未通过验证：'+sourceValidation.issues.join('；'));
  }
  const generated=conformalBrepShellMesh({...project,objects},topology,shell.tolerance);
  const stats:BrepShellMeshStats={
    generation:'parametric',sharedBoundarySegments:generated.sharedBoundarySegments,
    maxBoundaryChordErrorMm:generated.maxBoundaryChordErrorMm,
    maxInteriorErrorMm:generated.maxInteriorErrorMm,
    interiorRefinementRounds:generated.interiorRefinementRounds,
    sourceTriangles:base.triangles,outputTriangles:generated.mesh.triangles
  };
  const validation=validateShellGeometry(project,topology,shell.tolerance,generated.mesh);
  if(validation.classification!=='solid_candidate')throw new Error(
    `封闭壳体网格修复未通过验证（${stats.generation}，${generated.mesh.triangles} 三角面）：`+
    validation.issues.join('；'));
  return {mesh:generated.mesh,stats,validation,revision:project.revision,shellId};
}
