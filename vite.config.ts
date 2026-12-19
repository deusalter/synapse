import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Strips legacy `.woff` fallbacks from @fontsource CSS rules while keeping `.woff2`.
 * Synapse targets WebView2 (Chrome 111+) and WKWebView (Safari 16.4+), both with 100% WOFF2 support.
 * Eliminates ~1.05 MB (69 files) of dead legacy font assets with zero visual change.
 */
function stripLegacyWoffPlugin(): Plugin {
  return {
    name: 'synapse-strip-legacy-woff',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('.css') || !id.includes('@fontsource')) return null;
      const next = code.replace(/,\s*url\([^)]*\.woff['"]?\)\s*format\(['"]woff['"]\)/g, '');
      return next === code ? null : { code: next, map: null };
    },
  };
}

export default defineConfig({
  plugins: [stripLegacyWoffPlugin(), react()],
  css: {
    postcss: {
      plugins: [
        {
          postcssPlugin: 'synapse-strip-legacy-woff-decls',
          Declaration(decl: { prop: string; value: string }) {
            if (decl.prop === 'src' && decl.value.includes('.woff2') && decl.value.includes('.woff')) {
              decl.value = decl.value.replace(/,\s*url\([^)]*\.woff['"]?\)\s*format\(['"]woff['"]\)/g, '');
            }
          },
        },
      ],
    },
  },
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
