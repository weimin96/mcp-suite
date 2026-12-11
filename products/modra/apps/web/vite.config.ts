import {defineConfig,type Plugin} from 'vite';
import {hasCurrentWasmArtifact,wasmArtifact} from '../../scripts/modra-web-wasm-artifact.mjs';
import react from '@vitejs/plugin-react';

function wasmPreviewAsset():Plugin{
  const id='virtual:modra-preview-wasm';
  return {
    name:'modra-preview-wasm',
    resolveId(source){if(source===id)return '\0'+id;},
    load(source){
      if(source!=='\0'+id)return;
      if(process.env.MODRA_WEB_WASM_PREVIEW!=='1')return 'export default null';
      if(!hasCurrentWasmArtifact()){
        this.warn('Modra WASM preview disabled: build the current kernel artifact first.');
        return 'export default null';
      }
      return `export {default} from ${JSON.stringify(wasmArtifact+'?url&no-inline')};`;
    }
  };
}

export default defineConfig({
  plugins:[react(),wasmPreviewAsset()],
  server:{proxy:{'/api':'http://127.0.0.1:3211','/mcp':'http://127.0.0.1:3211'}},
  build:{
    outDir:'dist',
    rollupOptions:{output:{
      // The viewport is intentionally lazy. Keep the CAD renderer's vendor
      // chunks independently cacheable so a small app update does not
      // invalidate a monolithic ~1 MB Three/R3F/Drei chunk.
      manualChunks(id){
        if(id.includes('/node_modules/three/examples/'))return 'three-addons';
        if(id.includes('/node_modules/three/'))return 'three-core';
        if(id.includes('/node_modules/three-stdlib/'))return 'three-stdlib';
        if(id.includes('/node_modules/@react-three/fiber/'))return 'react-three-fiber';
        if(id.includes('/node_modules/@react-three/drei/'))return 'react-three-drei';
      }
    }}
  }
});
