/** Small real SHP/DBF binaries shared by unit tests and local browser smoke; no network or downloads. */
import { strToU8, zipSync } from 'fflate'

export const WEB_MERCATOR_WKT = 'PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]],PROJECTION["Mercator_Auxiliary_Sphere"],PARAMETER["False_Easting",0],PARAMETER["False_Northing",0],PARAMETER["Central_Meridian",0],PARAMETER["Standard_Parallel_1",0],UNIT["Meter",1]]'

export function pointShapefileParts(x=1113194.9079327357, y=2273030.92698769, prj=WEB_MERCATOR_WKT) {
  const shp = new Uint8Array(128), shape = new DataView(shp.buffer)
  shape.setInt32(0,9994); shape.setInt32(24,64); shape.setInt32(28,1000,true); shape.setInt32(32,1,true)
  for (const offset of [36,52]) shape.setFloat64(offset,x,true)
  for (const offset of [44,60]) shape.setFloat64(offset,y,true)
  shape.setInt32(100,1); shape.setInt32(104,10); shape.setInt32(108,1,true)
  shape.setFloat64(112,x,true); shape.setFloat64(120,y,true)
  const dbf=new Uint8Array(75), table=new DataView(dbf.buffer)
  dbf.set([3,126,1,1]); table.setUint32(4,1,true); table.setUint16(8,65,true); table.setUint16(10,9,true)
  dbf.set(strToU8('NAME'),32); dbf[43]=67; dbf[48]=8; dbf[64]=13
  dbf.set(strToU8(' sample  '),65); dbf[74]=26
  return {'sample.shp':shp,'sample.dbf':dbf,'sample.prj':strToU8(prj)}
}
export function pointShapefileZip(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(zipSync(pointShapefileParts()))
}
