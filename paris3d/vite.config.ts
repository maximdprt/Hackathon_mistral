import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // Données transports : serveur Python de Clément (python app.py, port 8765)
    proxy: { '/api': 'http://127.0.0.1:8765' },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
  },
});
