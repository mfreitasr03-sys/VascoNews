// Persistência local (Etapa 3, sem auth).
//
// - Favoritos: localStorage, com um retrato do cluster (título, resumo,
//   fonte, link, relevância) para a tela funcionar offline. Quando houver
//   auth (Etapa 4+), a sincronização deve usar a tabela `favorites` do
//   backend (db/migrations/001_init.sql) — o `id` do cluster já é a chave
//   e o retrato local vira só cache. Nenhuma migration nova foi necessária.
// - Alertas por tema: só interface + persistência local nesta etapa.
//   O envio (push) é da Etapa 4; nada aqui dispara notificação.
// - Tema: escuro (padrão) ou claro, persistido.

import type { AlertTopic, ClusterCard } from '../types';
import { ALERT_TOPICS } from '../types';

const FAVORITES_KEY = 'vasco-news:favorites:v1';
const ALERTS_KEY = 'vasco-news:alerts:v1';
const THEME_KEY = 'vasco-news:theme:v1';

export interface FavoriteCluster {
  id: string;
  title: string;
  summary: string | null;
  url: string;
  sourceName: string;
  publishedAt: string | null;
  relevance: number;
  category: string | null;
  savedAt: string;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Armazenamento cheio/indisponível: favoritos e alertas são
    // conveniência local; o app segue sem persistir.
  }
}

// --- Favoritos -----------------------------------------------------------

export function loadFavorites(): FavoriteCluster[] {
  const list = readJson<FavoriteCluster[]>(FAVORITES_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function isFavorite(id: string): boolean {
  return loadFavorites().some((f) => f.id === id);
}

export function favoriteFromCluster(cluster: ClusterCard): FavoriteCluster {
  const rep = cluster.representative;
  return {
    id: cluster.id,
    title: cluster.title,
    summary: cluster.summary ?? rep?.excerpt ?? null,
    url: rep?.url ?? cluster.articles[0]?.url ?? '',
    sourceName: rep?.source.name ?? cluster.sources[0]?.name ?? '',
    publishedAt: cluster.published_at,
    relevance: cluster.relevance,
    category: cluster.primary_category,
    savedAt: new Date().toISOString(),
  };
}

/** Alterna o favorito; devolve true se ficou favoritado. */
export function toggleFavorite(cluster: ClusterCard): boolean {
  const list = loadFavorites();
  const idx = list.findIndex((f) => f.id === cluster.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    writeJson(FAVORITES_KEY, list);
    return false;
  }
  list.unshift(favoriteFromCluster(cluster));
  writeJson(FAVORITES_KEY, list);
  return true;
}

export function removeFavorite(id: string): void {
  writeJson(
    FAVORITES_KEY,
    loadFavorites().filter((f) => f.id !== id),
  );
}

// --- Alertas -------------------------------------------------------------

export type AlertPrefs = Record<AlertTopic, boolean>;

export function defaultAlerts(): AlertPrefs {
  // Opt-in: tudo desligado por padrão; o usuário liga o que quiser.
  // Push real só na Etapa 4.
  return Object.fromEntries(ALERT_TOPICS.map((t) => [t, false])) as AlertPrefs;
}

export function loadAlerts(): AlertPrefs {
  const saved = readJson<Partial<AlertPrefs>>(ALERTS_KEY, {});
  return { ...defaultAlerts(), ...saved };
}

export function saveAlerts(prefs: AlertPrefs): void {
  writeJson(ALERTS_KEY, prefs);
}

// --- Tema ----------------------------------------------------------------

export type Theme = 'dark' | 'light';

export function loadTheme(): Theme {
  const saved = readJson<string | null>(THEME_KEY, null);
  if (saved === 'dark' || saved === 'light') return saved;
  return 'dark';
}

export function saveTheme(theme: Theme): void {
  writeJson(THEME_KEY, theme);
}
