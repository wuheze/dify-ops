import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  root: 'web',
  plugins: [vue()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4190', changeOrigin: false },
      '/login.html': { target: 'http://127.0.0.1:4190' },
      '/admin.html': { target: 'http://127.0.0.1:4190' },
    },
  },
});
