import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(({ command, mode }) => {
  const isDevBuild = command === 'serve' || mode === 'development';

  const requireProductionApiUrl = process.env.REQUIRE_PRODUCTION_API_URL === 'true';

  if (requireProductionApiUrl) {
    const rawUrl = (process.env.VITE_API_BASE_URL || '').trim();
    if (!rawUrl) {
      throw new Error(
        '[VISCANER Release Guard] Build release GAGAL: VITE_API_BASE_URL wajib diisi dengan URL backend HTTPS produksi.'
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(
        `[VISCANER Release Guard] Build release GAGAL: format VITE_API_BASE_URL tidak valid (${rawUrl}).`
      );
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '10.0.2.2' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost');
    if (parsed.protocol !== 'https:' || isLoopback) {
      throw new Error(
        `[VISCANER Release Guard] Build release GAGAL: VITE_API_BASE_URL wajib menggunakan HTTPS publik (bukan HTTP/localhost). Nilai diterima: ${rawUrl}`
      );
    }
  }

  return {
    define: {
      __VISCANER_DEV__: JSON.stringify(isDevBuild),
    },
    plugins: [
      {
        name: 'strip-aistudio-assets-on-build',
        apply: 'build',
        closeBundle(): void {
          const leakedDistAssets = path.resolve(import.meta.dirname, 'dist/assets/aistudio');
          if (fs.existsSync(leakedDistAssets)) {
            fs.rmSync(leakedDistAssets, { recursive: true, force: true });
          }
        },
      },
      {
        name: 'strip-dev-diagnostics-in-prod',
        enforce: 'pre',
        resolveId(source) {
          if (!isDevBuild && source.includes('DeveloperDiagnosticsPanel')) {
            return '\0virtual:empty-dev-diagnostics';
          }
          return null;
        },
        load(id) {
          if (id === '\0virtual:empty-dev-diagnostics') {
            return 'export const DeveloperDiagnosticsPanel = () => null;';
          }
          return null;
        },
      },
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png'],
        manifest: {
          id: '/',
          name: 'VISCANER — Document Scanner & OCR',
          short_name: 'VISCANER',
          description: 'Professional document scanner with perspective correction, enhancement filters, AI OCR, and multi-page PDF export.',
          theme_color: '#287FF5',
          background_color: '#F7F9FC',
          display: 'standalone',
          orientation: 'any',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/vendor/opencv.js', '**/assets/aistudio/**'],
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: /\/vendor\/opencv\.js$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'local-opencv-cache',
                expiration: {
                  maxEntries: 2,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/(docs\.opencv\.org|cdn\.jsdelivr\.net)\/.*opencv\.js$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'cdn-opencv-cache',
                expiration: {
                  maxEntries: 2,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
          type: 'module',
        },
      }),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('/pdf-lib/') || id.includes('/@pdf-lib/')) {
              return 'vendor-pdf-lib';
            }
            if (id.includes('/jspdf/') || id.includes('/fflate/') || id.includes('/canvg/')) {
              return 'vendor-jspdf';
            }
            if (id.includes('/jsqr/')) {
              return 'vendor-qr';
            }
            if (id.includes('/lucide-react/')) {
              return 'vendor-icons';
            }
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
