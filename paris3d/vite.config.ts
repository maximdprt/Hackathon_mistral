import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // Adresse lisible : http://paris.localhost:5173 (tout *.localhost pointe sur la machine)
    host: 'localhost',
    port: 5173,
    strictPort: true,
    allowedHosts: ['.localhost'],
    // Données transports + assistant : serveur Python de Clément (python app.py, port 8765).
    // L'assistant vérifie que Origin == Host : on présente la requête comme venant du serveur cible.
    proxy: {
      '/api': {
        target: process.env.API_TARGET ?? 'http://127.0.0.1:8765',
        changeOrigin: true,
        configure: (proxy) => proxy.on('proxyReq', (req) => req.setHeader('Origin', process.env.API_TARGET ?? 'http://127.0.0.1:8765')),
      },
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
});
