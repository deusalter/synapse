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
    // CSS is lowered/prefixed by esbuild for both webviews: WebView2 (Chromium) on Windows and
    // WKWebView on macOS 13+ (Safari 16.4 baseline). This adds -webkit-backdrop-filter,
    // -webkit-user-select, -webkit-mask-*, -webkit-background-clip etc. next to the standard
    // properties (identical in Chromium) and would lower CSS nesting. Inline React styles are
    // not covered: those carry their -webkit- twins by hand.
    cssTarget: ['chrome111', 'safari16.4'],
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
          return undefined;
        },
      },
    },
  },
});
