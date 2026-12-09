import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins:[react()],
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
