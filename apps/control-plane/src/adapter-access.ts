import {createHash,timingSafeEqual} from 'node:crypto';
import type {ControlProduct} from '@mcp-suite/control-contracts';
import {Fault} from './model.js';

export const authenticated=(supplied:string|undefined,secret:string)=>!!supplied&&timingSafeEqual(
  createHash('sha256').update(supplied).digest(),createHash('sha256').update('Bearer '+secret).digest());

export function adapterAccess(tokens:ReadonlyMap<ControlProduct,string>){
  const products=[...tokens.keys()];
  return {
    products,
    authorize(product:ControlProduct,bearer:string|undefined,unconfiguredStatus:404|503){
      const token=tokens.get(product);
      if(!token)throw new Fault(unconfiguredStatus,unconfiguredStatus===404?'此地图产品未配置':'此产品未配置');
      if(!authenticated(bearer,token))throw new Fault(401,'Runtime 凭据无效');
    },
  };
}
