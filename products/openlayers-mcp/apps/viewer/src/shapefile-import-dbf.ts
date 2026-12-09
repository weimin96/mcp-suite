/** ArcGIS/QGIS shapefiles use a dBASE III attribute table. Decode only supported field types;
 * never reinterpret memo pointers as text, skip deleted rows, preserve blank attributes as null. */
export function readDbf(bytes: Uint8Array, cpg: Uint8Array | undefined, count: number) {
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  if (bytes.length < 33 || bytes[0] !== 3) throw new Error('Expected a dBASE III shapefile attribute table')
  const rows = view.getUint32(4,true), header = view.getUint16(8,true), width = view.getUint16(10,true)
  if (rows !== count || header < 33 || header > bytes.length || (header-33)%32 !== 0 || header > 32*128+33
    || !width || width*rows + header > bytes.length || bytes[header-1] !== 13)
    throw new Error('Invalid DBF table dimensions or SHP/DBF record count mismatch')
  const declared = cpg ? new TextDecoder('utf-8',{fatal:true}).decode(cpg).trim() : undefined
  const aliases: Record<string,string> = {'65001':'utf-8','936':'gbk','950':'big5','932':'shift_jis','949':'euc-kr'}
  const languageIds: Record<number,string> = { 0x03:'windows-1252', 0x57:'windows-1252', 0x7a:'gbk', 0x78:'big5', 0x7b:'shift_jis' }
  let label = declared || languageIds[bytes[29]!] || 'utf-8'
  label = label.replace(/^ANSI\s+/i,'')
  label = aliases[label] ?? label.replace(/^(\d{4})$/,'windows-$1')
  let decoder: TextDecoder
  try { decoder = new TextDecoder(label,{fatal:true}) } catch { throw new Error('Unsupported DBF .cpg encoding') }
  const fields: {name:string; kind:string; offset:number; size:number}[] = [], names = new Set<string>()
  let fieldStart = 1
  for (let p=32;p<header-1;p+=32) {
    const fieldBytes=bytes.subarray(p,p+11), zero=fieldBytes.indexOf(0)
    const name = decoder.decode(zero<0?fieldBytes:fieldBytes.subarray(0,zero)).trim()
    const kind = String.fromCharCode(bytes[p+11]!), size = bytes[p+16]!
    if (!name || names.has(name) || !size || !'CNFDL'.includes(kind) || (kind==='D' && size!==8) || (kind==='L' && size!==1))
      throw new Error('Invalid or unsupported DBF field descriptor: '+name)
    fields.push({name,kind,offset:fieldStart,size})
    names.add(name)
    fieldStart += size
  }
  if (fieldStart !== width || fields.length*rows > 500_000) throw new Error('DBF row width or attribute count exceeds supported limits')
  const attrs: (Record<string,unknown>|null)[] = []
  for(let i=0;i<rows;i++) {
    const start=header+i*width, flag=bytes[start]
    if(flag===42) { attrs.push(null);continue }
    if(flag!==32) throw new Error('Invalid DBF record flag')
    const props: Record<string,unknown> = Object.create(null)
    for(const {name,kind,offset,size} of fields) {
      const raw=decoder.decode(bytes.subarray(start+offset,start+offset+size)).replace(/\0+$/g,'').trim()
      let val: unknown = raw
      if(kind !== 'C' && !raw) val=null
      else if(kind==='N'||kind==='F') {
        if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(Number(raw))) throw new Error('Invalid DBF number in '+name)
        val=Number(raw)
      } else if(kind==='D') {
        if (raw==='00000000') val=null
        else if (!/^\d{8}$/.test(raw)) throw new Error('Invalid DBF date in '+name)
        else val=raw.slice(0,4)+'-'+raw.slice(4,6)+'-'+raw.slice(6,8)
      } else if(kind==='L') {
        if(!/^[YNTF?]$/i.test(raw)) throw new Error('Invalid DBF logical value in '+name)
        val=raw==='?'?null:/^[YT]$/i.test(raw)
      }
      props[name]=val
    }
    attrs.push(props)
  }
  return attrs
}
