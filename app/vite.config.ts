import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';

// PWA: service worker gerado pelo Workbox (vite-plugin-pwa).
// - Rotas da API (/feed, /articles, /clusters, /sources, /categories, /videos):
//   NetworkFirst com fallback para o cache (1 dia) — o feed já visto
//   continua legível offline; nada é servido como se fosse novo.
// - Imagens (miniaturas das fontes): CacheFirst (7 dias).
// - App shell (JS/CSS/HTML): precache do build.
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'Vasco365',
        short_name: 'Vasco365',
        description:
          '365 dias ligado no Vascão. Portal independente (não oficial) de notícias sobre o Vasco da Gama.',
        lang: 'pt-BR',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0b0b0d',
        theme_color: '#0b0b0d',
        icons: [
          {
            src: '/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        // Web Push: handlers de push/notificationclick vivem em
        // public/push-handler.js e são importados pelo service worker
        // gerado — mesmo SW do PWA, sem segundo registro disputando
        // escopo e sem dependência nova.
        importScripts: ['/push-handler.js'],
        runtimeCaching: [
          {
            // Qualquer origem da API (o app aponta para ela por VITE_API_URL).
            urlPattern: /^https?:\/\/[^/]+\/(feed|articles|clusters|sources|categories|videos|api\/)/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'vasco-api',
              networkTimeoutSeconds: 8,
              expiration: { maxEntries: 120, maxAgeSeconds: 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            urlPattern: /\.(?:png|jpg|jpeg|gif|webp|svg)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'vasco-images',
              expiration: { maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  server: { port: 5173 },
  preview: { port: 4173 },
  test: { environment: 'jsdom', globals: true, setupFiles: ['./src/test/setup.ts'] },
});
