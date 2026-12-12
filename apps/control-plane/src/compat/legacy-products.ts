import {controlProducts,isControlProduct,type ControlProduct} from '@mcp-suite/control-contracts';
import {Fault} from '../model.js';

/** Older products authenticate through their adapter, never through a
 * cross-plugin service credential. Keep their name mapping out of policy. */
export function legacyProduct({manifest}:{manifest:{id:string;legacyProduct?:unknown}}):ControlProduct|undefined {
  const fixed=controlProducts.find(product=>manifest.id==='product.'+product);
  const claimed=manifest.legacyProduct;
  if(claimed===undefined)return fixed;
  if(!isControlProduct(claimed)||(fixed&&fixed!==claimed))throw new Fault(403,'旧产品映射无效');
  return claimed;
}

export function isLegacyPlugin(id:string) {
  return legacyProduct({manifest:{id}})!==undefined;
}

/** The legacy Viewer contract is deliberately not part of plugin manifests. */
export const legacyViewerRequestHeaders=['x-cesium-session-id'] as const;
