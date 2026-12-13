import {createRequire} from 'node:module';
import {test} from 'node:test';
import {development,evaluate,holdout,verification} from '../apps/control-plane/test/workspace-discovery-eval.js';

// Optional tokenizer is installed separately. Never estimate tokens from bytes.
const withTokens=process.argv.includes('--tokens');
const bpe=withTokens?createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base'):undefined;
const measure=bpe?(value:unknown)=>bpe.encode(JSON.stringify(value)).length:undefined;
test('bounded workspace discovery: synthetic HTTP / MCP / SQLite',async t=>{
  for(const [split,tasks] of Object.entries({development,holdout,verification})){
    const result=await evaluate(t,tasks,measure);
    t.diagnostic(JSON.stringify({split,model:'none',tokenizer:withTokens?'o200k_base':null,...result}));
  }
});
