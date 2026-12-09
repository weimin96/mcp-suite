import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {resolve, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
const args = process.argv.slice(2)
const dest = args.find(x => !x.startsWith('--'))
if (!dest || args.filter(x=>!x.startsWith('--')).length !== 1 || args.some(x=>x.startsWith('--') && !['--browser','--check'].includes(x)))
  throw new Error('Usage: node scripts/sync-consumer.mjs [--check] [--browser] <consumer-src/vendor>')
const root = fileURLToPath(new URL('../src/', import.meta.url))
if(resolve(dest) === resolve(root)) throw new Error('Destination equals canonical source')
const names = args.includes('--browser') ? ['map-connection-policy.ts'] : ['map-connection-policy.ts','mcp-map-connection.ts']
const header = '// GENERATED from @local/mcp-map-connection; edit the canonical source, not this snapshot. sha256='
for (const name of names) {
  const input = await readFile(join(root,name),'utf8')
  const output = header + createHash('sha256').update(input).digest('hex') + '\n' + input
  const path = resolve(dest,name)
  const existing = await readFile(path,'utf8').catch(e=>{ if (e.code==='ENOENT') return null; throw e })
  if (existing === output) { console.log('ok',name); continue }
  if(args.includes('--check')) { console.error('missing or stale snapshot:',name); process.exitCode=1; continue }
  if(existing !== null && !existing.startsWith(header)) throw new Error('Will not replace unrecognized source: '+name)
  await mkdir(resolve(dest),{recursive:true})
  await writeFile(path,output)
  console.log('synced',name)
}
