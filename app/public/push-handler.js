// Handlers de Web Push do Vasco News (front das notificações).
//
// Este arquivo é importado pelo service worker gerado pelo Workbox
// (vite.config.ts → workbox.importScripts), então roda no mesmo service
// worker do PWA, no escopo '/'. Sem dependência nova e sem segundo
// service worker disputando escopo.
//
// Payload do backend: { title, body, icon, tag, url, data } — título
// "Vasco News — Mercado da bola" / "Vasco News — Pré-jogo", corpo com a
// chamada real, url = https://vasnoticias.vercel.app/?artigo=<id>.
// Se o conteúdo do handler mudar, renomear o arquivo (push-handler-v2.js)
// e atualizar o vite.config.ts: importScripts pode vir do cache HTTP.

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : '' };
  }
  const title = payload.title || 'Vasco News';
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/icon.svg',
    badge: '/icon.svg',
    tag: payload.tag || undefined,
    data: { url: payload.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url =
    (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of clients) {
        if ('focus' in client) {
          await client.focus();
          // App já aberto: ele ouve esta mensagem e abre a matéria
          // (?artigo=<id>) sem recarregar a página.
          client.postMessage({ type: 'vasco-open-url', url });
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
