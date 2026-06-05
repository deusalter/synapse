import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/')) {
            if (normalized.includes('/lucide-react/')) {
              return 'vendor-lucide';
            }
            if (
              normalized.includes('/react/') ||
              normalized.includes('/react-dom/') ||
              normalized.includes('/scheduler/') ||
              normalized.includes('/zustand/') ||
              normalized.includes('/use-sync-external-store/')
            ) {
              return 'vendor-react';
            }
          }
          if (normalized.includes('/src/visualizer/')) {
            return 'visualizer-engine';
          }
          if (normalized.includes('/src/components/fullscreen/')) {
            return 'fullscreen-stage';
          }
          return undefined;
        },
      },
    },
  },
});
