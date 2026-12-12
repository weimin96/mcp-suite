// Runs in a separate killable process inside the plugin container.
// Preview 1 command modules only, no host filesystem, env or socket preopens.
import {readFile} from 'node:fs/promises';
import {WASI} from 'node:wasi';
const path=process.argv[2];
const wasi=new WASI({version:'preview1',args:['plugin'],env:{},preopens:{},returnOnExit:true});
const module=await WebAssembly.compile(await readFile(path));
const instance=await WebAssembly.instantiate(module,wasi.getImportObject());
const status=wasi.start(instance);
if(status!==0)process.exitCode=status;
