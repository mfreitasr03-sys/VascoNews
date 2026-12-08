// Cache offline dos clusters já vistos (IndexedDB).
//
// O que fica offline: o último feed carregado (até 100 clusters, com
// título, resumo, fontes e link) e as imagens já baixadas (via service
// worker, CacheFirst). O que NÃO fica offline: busca (precisa do índice
// full-text do Postgres), detalhe de cluster nunca aberto, e qualquer
// conteúdo novo — offline o app mostra o que já foi visto, marcado como
// "offline", nunca como se fosse atualizado.
//
// O service worker (Workbox, vite.config.ts) também cacheia as respostas
// GET da API por 1 dia; este IndexedDB é a segunda camada, lida pelo app
// para renderizar o feed quando nem a rede nem o cache do SW respondem.

import type { ClusterCard } from '../types';

const DB_NAME = 'vasco-news-db';
const STORE = 'feed';
const KEY = 'latest-feed';
const MAX_CLUSTERS = 100;

export interface CachedFeed {
  clusters: ClusterCard[];
  savedAt: string;
  category: string | null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveFeedCache(
  clusters: ClusterCard[],
  category: string | null,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDb();
    const value: CachedFeed = {
      clusters: clusters.slice(0, MAX_CLUSTERS),
      savedAt: new Date().toISOString(),
      category,
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // IndexedDB indisponível (modo privado, etc.): o app segue sem
    // cache offline; o service worker ainda cobre imagens e API.
  }
}

export async function loadFeedCache(): Promise<CachedFeed | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await openDb();
    const value = await new Promise<CachedFeed | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve((req.result as CachedFeed) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return value;
  } catch {
    return null;
  }
}
