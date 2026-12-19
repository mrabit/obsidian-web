import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'web',
  base: '/share/',
  plugins: [react()],
  build: {
    outDir: '../dist/web/share',
    emptyOutDir: true,
    rollupOptions: {
      input: 'web/share.html',
    },
  },
})
