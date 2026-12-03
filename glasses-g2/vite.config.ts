import { defineConfig } from 'vite'

export default defineConfig({
  // relative asset paths: the .ehpk is served from wherever the Even app unpacks it
  base: './',
  build: { target: 'es2022' },
  server: { port: 5173, strictPort: true },
})
