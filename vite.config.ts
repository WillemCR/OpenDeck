import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = `http://127.0.0.1:${process.env.PORT ?? 4910}`;

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 4990,
    strictPort: true,
    // '/api/' with the slash, so the app's own /api.ts module is not proxied.
    proxy: { '/api/': { target: api, changeOrigin: false } },
  },
});
