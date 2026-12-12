export const controlProducts=['modra','cesium','openlayers'] as const;
export type ControlProduct=typeof controlProducts[number];
export type MapProduct=Exclude<ControlProduct,'modra'>;
export const isControlProduct = (value:unknown):value is ControlProduct => controlProducts.some(product => product === value)
export const isMapProduct = (value:unknown):value is MapProduct => isControlProduct(value) && value !== 'modra'
export const isControlUuid = (value:unknown):value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
export const isControlKey = (value:unknown):boolean => typeof value === 'string' && value.startsWith('mcpctl_')
export const hasControlKeyPrefix = (value:unknown,product:ControlProduct):value is string =>
  typeof value === 'string' && (isControlKey(value) || (product === legacyDefaultProduct && isLegacyProductKey(value)))

/** The current control plane always returns the credential generation as well as its space. */
export type ControlGrant = {spaceId:string;keyId:string}
/** Original map authorities only returned spaceId. Absence is distinct from a malformed ID. */
export type ControlGrantReply = {spaceId:string;keyId?:string}
export type ControlIntrospection = {active:boolean}
export type HeartbeatAcknowledgement = {ok:true}

export function controlRecord(value:unknown):Record<string,unknown>|undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined
}

export function readControlGrantReply(value:unknown):ControlGrantReply|undefined {
  const reply=controlRecord(value)
  if (!reply || !isControlUuid(reply.spaceId) || (reply.keyId !== undefined && !isControlUuid(reply.keyId))) return undefined
  const spaceId=reply.spaceId.toLowerCase()
  return reply.keyId === undefined ? {spaceId} : {spaceId,keyId:reply.keyId.toLowerCase()}
}

/** Compatibility-only behavior. Dynamic plugins never inherit these grants. */
export const legacyDefaultProduct:ControlProduct='modra';
export const defaultLegacyGrants=():ControlProduct[]=>[legacyDefaultProduct];
export const isLegacyProductKey=(hint:string)=>hint.startsWith('modra_sk_');
export const supportsLegacyGrants=(hint:string,grants:readonly ControlProduct[])=>
  !isLegacyProductKey(hint)||grants.every(product=>product===legacyDefaultProduct);
