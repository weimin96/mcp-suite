import {defineConfig} from 'vite'
import tailwindcss from '@tailwindcss/vite'
import {fileURLToPath} from 'node:url'
export default defineConfig({
  base:'/assets/react-admin/',
  plugins:[tailwindcss()],
  resolve:{alias:{'@':fileURLToPath(new URL('./src',import.meta.url))}},
  build:{outDir:'../public/react-admin',emptyOutDir:true},
})
