import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import type {IfcEditOperation} from '@modra/shared';
import {IfcImportError,IFC_IMPORT_MAX_BYTES,parseIfcBytes,type ParsedIfcReference} from './ifc-import.js';
import {
  configuredIfcPython,IfcProcessError,runIfcProcess
} from './ifc-process.js';

/** The editor CLI is fixed next to the product sources. Only the interpreter
 * is operator-configurable; request content never selects a path or command. */
export const IFC_EDITOR_PATH=fileURLToPath(new URL('../../../ifc/ifc_editor.py',import.meta.url));
export const IFC_EDIT_MAX_OPERATIONS=64;
/** The Python envelope limit is 48 MiB; one 32 MiB source plus bounded
 * operations stays below it, but the assembled request is still checked. */
const MAX_REQUEST_BYTES=48*1024*1024;
const MAX_OPERATION_TEXT=65_535;
const MAX_IDENTIFIER=255;
const MAX_TYPE_NAME=128;
const COORDINATE_TRANSFORM='ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)';

export type IfcEditOutcome='rejected'|'unsupported';
export class IfcEditError extends Error{
  constructor(readonly code:string,message:string,readonly status:number,
    readonly details?:unknown,readonly outcome:IfcEditOutcome='rejected'){
    super(message);
    this.name='IfcEditError';
  }
}

const digestSchema=z.string().regex(/^[0-9a-f]{64}$/);
const ifc4Schema=z.string().refine(value=>value.startsWith('IFC4'),'仅支持 IFC4 系列模型');
const identifierSchema=z.string().min(1).max(MAX_IDENTIFIER);
const scalarValueSchema=z.union([
  z.string().max(MAX_OPERATION_TEXT),z.number().finite(),z.boolean()
]);
const setElementAttributeSchema=z.strictObject({
  kind:z.literal('setElementAttribute'),
  globalId:identifierSchema,
  attribute:z.enum(['Name','Description','Tag']),
  value:z.string().max(MAX_OPERATION_TEXT).nullable()
});
const setElementPropertySchema=z.strictObject({
  kind:z.literal('setElementProperty'),
  globalId:identifierSchema,
  propertySetGlobalId:identifierSchema.optional(),
  propertySetName:identifierSchema.optional(),
  property:identifierSchema,
  valueType:z.string().min(1).max(MAX_TYPE_NAME)
    .regex(/^Ifc[A-Za-z][A-Za-z0-9_]*$/,'valueType 必须是 IFC 标量类型名'),
  value:scalarValueSchema
});
export const operationsSchema=z.array(z.union([
  setElementAttributeSchema,setElementPropertySchema
])).min(1).max(IFC_EDIT_MAX_OPERATIONS).superRefine((operations,context)=>{
  operations.forEach((operation,index)=>{
    if(operation.kind==='setElementProperty'&&operation.propertySetGlobalId===undefined&&
      operation.propertySetName===undefined){
      context.addIssue({
        code:'custom',path:[index,'propertySetGlobalId'],
        message:'setElementProperty 必须提供 propertySetGlobalId 或 propertySetName'
      });
    }
  });
});

const operationRecordSchema=z.object({
  kind:z.enum(['setElementAttribute','setElementProperty']),
  globalId:z.string().min(1),
  ifcClass:z.string().min(1)
}).loose();
const successSchema=z.strictObject({
  format:z.literal('modra-ifc-editor'),version:z.literal(1),
  ok:z.literal(true),outcome:z.literal('edited'),
  source:z.strictObject({
    sha256:digestSchema,bytes:z.number().int().positive(),schema:ifc4Schema
  }),
  edited:z.strictObject({
    ifcBase64:z.string().min(1),sha256:digestSchema,
    bytes:z.number().int().positive(),schema:ifc4Schema
  }),
  output:z.object({
    upAxis:z.literal('Y'),lengthUnit:z.literal('mm'),
    coordinateSystem:z.literal('Y_UP_MM'),ifcToModra:z.literal(COORDINATE_TRANSFORM)
  }),
  counts:z.object({
    elements:z.number().int().nonnegative(),
    propertySets:z.number().int().nonnegative(),
    vertices:z.number().int().nonnegative(),
    triangles:z.number().int().nonnegative(),
    spatialNodes:z.number().int().nonnegative()
  }),
  operations:z.array(operationRecordSchema).min(1).max(IFC_EDIT_MAX_OPERATIONS),
  editedElementIds:z.array(z.string().min(1)).min(1),
  preservation:z.object({
    entityIdsUnchanged:z.literal(true),
    entityAttributesUnchanged:z.literal(true),
    tessellationUnchanged:z.literal(true),
    spatialUnchanged:z.literal(true),
    semanticUnchanged:z.literal(true),
    parserRevalidated:z.literal(true),
    schemaValidated:z.boolean()
  }),
  digests:z.object({
    tessellationSha256:digestSchema,spatialSha256:digestSchema
  })
});
const failureSchema=z.object({
  format:z.literal('modra-ifc-editor'),version:z.literal(1),
  ok:z.literal(false),outcome:z.enum(['rejected','unsupported']),
  error:z.object({
    code:z.string().min(1),message:z.string(),
    details:z.unknown().optional()
  })
});
type SuccessPayload=z.infer<typeof successSchema>;

function invalidResult(message:string,details?:unknown):IfcEditError{
  return new IfcEditError('ifc_edit_invalid_result',message,502,details);
}
function fromProcessError(error:IfcProcessError):IfcEditError{
  const codes:Record<string,string>={
    ifc_process_unavailable:'ifc_edit_unavailable',
    ifc_process_timeout:'ifc_edit_timeout',
    ifc_process_output_limit:'ifc_edit_output_limit',
    ifc_process_config_invalid:'ifc_edit_config_invalid'
  };
  return new IfcEditError(codes[error.code]??'ifc_edit_unavailable',
    error.message,error.status);
}
function statusForEditCode(code:string):number{
  const statuses:Record<string,number>={
    empty_input:400,request_too_large:413,source_too_large:413,limit_exceeded:413,
    invalid_request:400,invalid_operation:400,
    ifcopenshell_unavailable:503,
    internal_error:502,serialization_error:502,
    edited_output_invalid:502,schema_validation_failed:502,
    ifc_edit_unavailable:503,ifc_edit_timeout:504,
    ifc_edit_output_limit:502,ifc_edit_config_invalid:503,
    ifc_edit_invalid_result:502
  };
  return statuses[code]??422;
}

function decodeResult(output:Buffer):SuccessPayload{
  let value:unknown;
  try{
    value=JSON.parse(output.toString('utf8'));
  }catch{
    throw invalidResult('IFC 编辑进程返回了非 JSON 输出');
  }
  if(!value||typeof value!=='object'||(value as {format?:unknown}).format!=='modra-ifc-editor')
    throw invalidResult('IFC 编辑进程返回了未知协议');
  if((value as {ok?:unknown}).ok===false){
    const failure=failureSchema.safeParse(value);
    if(!failure.success)throw invalidResult('IFC 编辑失败响应格式无效');
    throw new IfcEditError(failure.data.error.code,failure.data.error.message,
      statusForEditCode(failure.data.error.code),failure.data.error.details,failure.data.outcome);
  }
  const success=successSchema.safeParse(value);
  if(!success.success){
    throw invalidResult('IFC 编辑结果未通过协议校验',
      {issues:success.error.issues.slice(0,8)});
  }
  return success.data;
}

const BASE64_PATTERN=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function decodeEditedBase64(value:string):Uint8Array{
  const maxEncoded=Math.ceil(IFC_IMPORT_MAX_BYTES/3)*4;
  if(value.length>maxEncoded)throw invalidResult('编辑后的 IFC Base64 超过输出上限');
  if(!BASE64_PATTERN.test(value))throw invalidResult('编辑后的 IFC 不是严格 Base64');
  const bytes=Buffer.from(value,'base64');
  if(bytes.toString('base64')!==value)
    throw invalidResult('编辑后的 IFC Base64 不是规范编码');
  return bytes;
}

/** Apply bounded semantic edits to one exact IFC byte string.
 *
 * The trusted editor process receives the source Base64, its SHA-256 and
 * byte length, plus schema-validated operations. Its response is checked
 * against the source digest and edited digest/byte length, and the actual
 * edited bytes are reparsed with `parseIfcBytes` before anything is returned.
 * The returned `parsed` view is therefore bound to the exact returned bytes,
 * not to the editor process's self-reported preservation flags. */
export async function editIfcBytes(bytes:Uint8Array,operations:IfcEditOperation[]):
  Promise<{bytes:Uint8Array;parsed:ParsedIfcReference}>{
  if(!(bytes instanceof Uint8Array))throw new IfcEditError('invalid_source','源 IFC 必须是字节',400);
  if(!bytes.length)throw new IfcEditError('empty_input','IFC 文件为空',400);
  if(bytes.length>IFC_IMPORT_MAX_BYTES){
    throw new IfcEditError('source_too_large',
      `IFC 文件超过 ${IFC_IMPORT_MAX_BYTES/1024/1024} MiB 上限`,413);
  }
  const parsedOperations=operationsSchema.safeParse(operations);
  if(!parsedOperations.success){
    throw new IfcEditError('invalid_request','IFC 编辑操作未通过校验',400,
      {issues:parsedOperations.error.issues.slice(0,8)});
  }
  const source=Buffer.from(bytes);
  const sourceDigest=createHash('sha256').update(source).digest('hex');
  const request=Buffer.from(JSON.stringify({
    format:'modra-ifc-editor-request',version:1,
    source:{base64:source.toString('base64'),sha256:sourceDigest,bytes:source.length},
    operations:parsedOperations.data
  }));
  if(request.length>MAX_REQUEST_BYTES){
    throw new IfcEditError('request_too_large',
      `IFC 编辑请求超过 ${MAX_REQUEST_BYTES/1024/1024} MiB 上限`,413);
  }

  let python:string;
  try{python=configuredIfcPython();}
  catch(error){
    if(error instanceof IfcProcessError)throw fromProcessError(error);
    throw error;
  }
  let output:Buffer;
  try{output=await runIfcProcess(python,IFC_EDITOR_PATH,request);}
  catch(error){
    if(error instanceof IfcProcessError)throw fromProcessError(error);
    throw error;
  }
  if(!output.length)throw invalidResult('IFC 编辑进程没有返回结果');
  const result=decodeResult(output);

  if(result.source.sha256!==sourceDigest||result.source.bytes!==source.length){
    throw invalidResult('IFC 编辑结果声明的源摘要或字节数不一致');
  }
  if(result.operations.length!==parsedOperations.data.length){
    throw invalidResult('IFC 编辑结果的操作数量与请求不一致');
  }
  for(let index=0;index<parsedOperations.data.length;index++){
    const operation=parsedOperations.data[index]!;
    const record=result.operations[index]!;
    if(record.kind!==operation.kind||record.globalId!==operation.globalId){
      throw invalidResult('IFC 编辑结果的操作顺序或目标与请求不一致',{index});
    }
  }
  const targets=new Set(parsedOperations.data.map(operation=>operation.globalId));
  if(result.editedElementIds.length!==targets.size||
    result.editedElementIds.some(globalId=>!targets.has(globalId))){
    throw invalidResult('IFC 编辑结果的构件集合与请求不一致');
  }

  const editedBytes=decodeEditedBase64(result.edited.ifcBase64);
  const editedDigest=createHash('sha256').update(editedBytes).digest('hex');
  if(result.edited.sha256!==editedDigest||result.edited.bytes!==editedBytes.length){
    throw invalidResult('编辑后的 IFC 摘要或字节数与 Base64 内容不一致');
  }
  if(result.edited.schema!==result.source.schema){
    throw invalidResult('编辑后的 IFC schema 与源模型不一致');
  }

  let parsed:ParsedIfcReference;
  try{
    parsed=await parseIfcBytes(editedBytes);
  }catch(error){
    throw new IfcEditError('edited_output_invalid',
      '编辑后的 IFC 未通过服务端复解析',502,{
        code:error instanceof IfcImportError?error.code:'ifc_import_invalid_result',
        message:error instanceof Error?error.message:'IFC 复解析失败'
      });
  }
  if(parsed.summary.digest!==editedDigest||
    parsed.summary.byteLength!==editedBytes.length){
    throw invalidResult('服务端复解析结果未被绑定到编辑后的字节');
  }
  if(parsed.summary.schema!==result.edited.schema){
    throw invalidResult('服务端复解析的 schema 与编辑结果不一致');
  }
  const counts=parsed.summary.counts;
  if(result.counts.elements!==counts.elements||
    result.counts.spatialNodes!==counts.spatialNodes||
    result.counts.vertices!==counts.vertices||
    result.counts.triangles!==counts.triangles||
    result.counts.propertySets!==counts.propertySets){
    throw invalidResult('IFC 编辑结果的计数与服务端复解析不一致');
  }
  const parsedIds=new Set(parsed.elements.map(element=>element.globalId));
  if(result.editedElementIds.some(globalId=>!parsedIds.has(globalId))){
    throw invalidResult('IFC 编辑结果包含复解析中不存在的构件');
  }
  return {bytes:editedBytes,parsed};
}
