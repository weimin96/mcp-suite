// jsts 2.7's public UMD bundle includes the Geometry convenience operations.
// Keep this boundary to the methods we actually exercise on browser and Node.
declare module 'jsts' {
  interface Shape {
    isValid(): boolean
    isEmpty(): boolean
    intersects(other: Shape): boolean
    union(other: Shape): Shape
    intersection(other: Shape): Shape
    difference(other: Shape): Shape
    buffer(distance: number, quadrantSegments: number): Shape
  }
  const jsts: {
    io: {
      GeoJSONReader: new () => { read(geometry: import('geojson').Geometry): Shape }
      GeoJSONWriter: new () => { write(shape: Shape): import('geojson').Geometry }
    }
  }
  export default jsts
}
declare module 'd3-geo' {
  type XY = [number, number]
  interface Projection {
    (xy: XY): XY
    invert(xy: XY): XY
    rotate(angles: XY): Projection
    scale(factor: number): Projection
    translate(origin: XY): Projection
  }
  export const geoAzimuthalEquidistant: () => Projection
}
