import type {Response} from 'express';
import {isSpaceId} from './worker-commands.js';

export const DEFAULT_SPACE_ID='default';

export function requestSpace(response:Response):string{
  const spaceId:unknown=response.locals.modraSpaceId;
  if(!isSpaceId(spaceId))throw new Error('请求缺少有效的授权资源空间');
  return spaceId;
}
