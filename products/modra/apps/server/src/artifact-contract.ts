import {z} from 'zod';

export const svgView=z.enum(['top','front','right']);
export const tileSize=z.number().int().min(64).max(1024);
export const headSource=z.enum(['v1','v2']);
export const snapshotDigest=z.string().regex(/^[a-f0-9]{64}$/);
export const meshArtifact=z.discriminatedUnion('format',[
  z.strictObject({format:z.literal('png'),tileSize:tileSize.default(512)}),
  z.strictObject({format:z.literal('svg'),view:svgView.default('front')}),
  z.strictObject({format:z.literal('3mf')})
]);
export const projectArtifact=z.discriminatedUnion('format',[
  ...meshArtifact.options,
  z.strictObject({format:z.literal('ifc')}),
  z.strictObject({format:z.literal('step'),objectId:z.string().uuid()})
]);
export type MeshArtifact=z.output<typeof meshArtifact>;
export type ProjectArtifact=z.output<typeof projectArtifact>;
export type HeadGuard={revision:number;source: z.infer<typeof headSource>;digest?:string};

export const artifactTypes={
  png:'image/png',svg:'image/svg+xml', '3mf':'model/3mf',step:'model/step',ifc:'application/x-step'
};

export function artifactOptions(query:Record<string,unknown>):ProjectArtifact{
  const {revision:_,source:__,digest:___,tileSize:rawSize,...options}=query;
  return projectArtifact.parse({...options,...(rawSize===undefined?{}:{
    tileSize:z.string().regex(/^\d+$/).transform(Number).parse(rawSize)
  })});
}

export function artifactPath(projectId:string,artifact:ProjectArtifact,guard:HeadGuard){
  const query=new URLSearchParams({revision:String(guard.revision),source:guard.source});
  for(const [key,value] of Object.entries(artifact))query.set(key,String(value));
  if(guard.digest)query.set('digest',guard.digest);
  return `/api/projects/${projectId}/artifacts?${query}`;
}
