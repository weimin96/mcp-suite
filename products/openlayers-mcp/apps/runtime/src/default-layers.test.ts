import {it,expect,vi} from 'vitest'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createDefaultLayerProvider} from './default-layers.js'

it('reads a bounded product-private file only when standalone; rejects wrong-product/invalid updates and recovers',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'ol-tree-')),file=join(dir,'tree.json')
  const clock=vi.spyOn(Date,'now')
  let t=1000
  clock.mockImplementation(()=>t)
  try {
    const read=createDefaultLayerProvider(null,file)
    await expect(read.read('a')).rejects.toThrow()
    const tree={schemaVersion:1,product:'openlayers',nodes:[]}
    await writeFile(file,JSON.stringify(tree));t+=2000
    const first=await read.read('a')
    expect(first).toMatchObject({mode:'standalone',tree})
    expect((await read.read('b')).revision).toBe(first.revision)
    await writeFile(file,JSON.stringify({...tree,product:'cesium'}));t+=2000
    await expect(read.read('a')).rejects.toThrow()
    await expect(read.read('a')).rejects.toThrow()
    await writeFile(file,JSON.stringify(tree));t+=2000
    expect(await read.read('a')).toEqual(first)
    await writeFile(file,Buffer.alloc(524289));t+=2000
    await expect(read.read('a')).rejects.toThrow(/size/)
    expect(await createDefaultLayerProvider(null,undefined).read('a')).toEqual({mode:'none',tree:null,revision:null})
    expect(()=>createDefaultLayerProvider(null,' ')).toThrow()
  } finally {clock.mockRestore();await rm(dir,{recursive:true,force:true})}
})
