// Deterministic, fully materialized point columns. Regular grid addresses are the serving index.
import {crc32,deflateSync} from 'node:zlib'
const minX=110,minY=20,dx=8,dy=6
function chunk(type,data){
  const name=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length)
  name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc32(data,crc32(name)),data.length+8);return out
}
export function makeGrid(n){
  const [nx,ny]=n===100000?[400,250]:[1250,800]
  if(nx*ny!==n)throw new Error('Unsupported fixture cardinality')
  const lon=new Float64Array(n),lat=new Float64Array(n)
  for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
    const i=y*nx+x;lon[i]=minX+(x+.5)*dx/nx;lat[i]=minY+(y+.5)*dy/ny
  }
  const centers=[.23,.5,.76,.34].map(frac=>{const i=Math.floor(ny*frac)*nx+Math.floor(nx*frac);return {id:i,x:lon[i],y:lat[i]}})
  const span=(a,b,min,d,k)=>[Math.max(0,Math.min(k,Math.ceil((a-min)*k/d-.5))),Math.max(0,Math.min(k,Math.floor((b-min)*k/d-.5)+1))]
  function page(b,start,count){
    const [x0,x1]=span(b[0],b[2],minX,dx,nx),[y0,y1]=span(b[1],b[3],minY,dy,ny)
    const width=Math.max(0,x1-x0),matched=width*Math.max(0,y1-y0),features=[]
    for(let j=start;j<Math.min(matched,start+count);j++){
      const id=(y0+Math.floor(j/width))*nx+x0+j%width
      features.push({type:'Feature',id,geometry:{type:'Point',coordinates:[lon[id],lat[id]]},
        properties:{reference:'grid-'+id,bucket:id%5}})
    }
    return {type:'FeatureCollection',numberMatched:matched,numberReturned:features.length,features}
  }
  // Overview represents binned counts from the same grid, without expanding it into GeoJSON.
  const toLon=m=>m/20037508.342789244*180,toLat=m=>Math.atan(Math.sinh(m/6378137))*180/Math.PI
  function tile(b){
    const size=256,pixels=Buffer.alloc(size*(size*4+1)),columns=[],rows=[]
    for(let i=0;i<size;i++){
      const [xa,xb]=span(toLon(b[0]+(b[2]-b[0])*i/size),toLon(b[0]+(b[2]-b[0])*(i+1)/size),minX,dx,nx)
      const [ya,yb]=span(toLat(b[3]-(b[3]-b[1])*(i+1)/size),toLat(b[3]-(b[3]-b[1])*i/size),minY,dy,ny)
      columns.push(xb-xa);rows.push(yb-ya)
    }
    for(let y=0;y<size;y++)for(let x=0;x<size;x++){const i=y*(size*4+1)+1+x*4,k=columns[x]*rows[y]
      if(k>0){pixels[i]=50;pixels[i+1]=Math.min(225,132+k);pixels[i+2]=80;pixels[i+3]=255}}
    const header=Buffer.alloc(13);header.writeUInt32BE(size);header.writeUInt32BE(size,4);header[8]=8;header[9]=6
    return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))])
  }
  return {centers,page,tile,columnBytes:lon.byteLength+lat.byteLength}
}
