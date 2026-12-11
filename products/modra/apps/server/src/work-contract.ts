import {createHash} from 'node:crypto';
import type {Project,VersionSummary} from '@modra/shared';

/** Modra Work identity is the existing durable project ID. A Work version is
 * the immutable committed project revision; no chat/session identifier is
 * involved. `@mcp-suite/share-contracts` describes the same shape for the
 * cross-product share boundary. */
export type ModraWorkContract={
  workId:string;
  product:'modra';
  spaceId:string;
  title:string;
  headRevision:number;
  createdAt:string;
  updatedAt:string;
};
export type ModraWorkVersionContract={
  workId:string;
  revision:number;
  snapshotRef:string;
  /** Lowercase SHA-256 of the immutable revision payload. */
  snapshotDigest:string;
  createdAt:string;
  source:'ai'|'manual';
  parentRevision?:number;
};

export const workSnapshotRef=(workId:string,revision:number)=>
  `modra/projects/${workId}/versions/${revision}`;
export const projectDigest=(project:Project)=>
  createHash('sha256').update(JSON.stringify(project)).digest('hex');

export function workContract(project:Project,spaceId:string):ModraWorkContract{
  return {
    workId:project.id,product:'modra',spaceId,title:project.name,
    headRevision:project.revision,createdAt:project.createdAt,updatedAt:project.updatedAt
  };
}

export function workVersionSource(source:string):'ai'|'manual'{
  return source==='mcp'?'ai':'manual';
}

export function workVersionContract(project:Project,summary?:VersionSummary):ModraWorkVersionContract{
  return {
    workId:project.id,revision:project.revision,
    snapshotRef:workSnapshotRef(project.id,project.revision),
    snapshotDigest:projectDigest(project),
    createdAt:project.updatedAt,
    source:workVersionSource(summary?.source??'unknown'),
    ...(project.revision>1?{parentRevision:project.revision-1}:{})
  };
}
