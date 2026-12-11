// Cliente da API do backend (Etapas 1, 2 e 3.7).
// Base por env (VITE_API_URL), com default documentado para dev local.
// Nenhuma URL fixa no código além do default local.

import type {
  ArticlesResponse,
  CategoryInfo,
  ClusterDetail,
  FeedResponse,
  PublicArticleDetail,
  PublicVideo,
  SourceInfo,
  VideosResponse,
} from './types';

export const API_BASE = (
  import.meta.env.VITE_API_URL as string | undefined
)?.replace(/\/$/, '') || 'http://localhost:3000';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const FETCH_TIMEOUT_MS = 15000;

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: string };
        detail = body.error ? `: ${body.error}` : '';
      } catch {
        // Corpo não-JSON: segue com o status.
      }
      throw new ApiError(res.status, `API ${res.status}${detail}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(0, 'Tempo esgotado ao falar com a API');
    }
    throw new ApiError(0, 'Sem conexão com a API');
  } finally {
    clearTimeout(timer);
  }
}

export function buildFeedUrl(opts: {
  category?: string;
  cursor?: string;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  if (opts.category) params.set('category', opts.category);
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(opts.limit ?? 20));
  return `/feed?${params.toString()}`;
}

export function buildArticlesUrl(opts: {
  q?: string;
  category?: string;
  source?: string;
  cursor?: string;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  if (opts.q) params.set('q', opts.q);
  if (opts.category) params.set('category', opts.category);
  if (opts.source) params.set('source', opts.source);
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(opts.limit ?? 20));
  return `/articles?${params.toString()}`;
}

export function fetchFeed(opts: {
  category?: string;
  cursor?: string;
  limit?: number;
}): Promise<FeedResponse> {
  return fetchJson<FeedResponse>(buildFeedUrl(opts));
}

export function fetchCluster(id: string): Promise<ClusterDetail> {
  return fetchJson<ClusterDetail>(`/clusters/${encodeURIComponent(id)}`);
}

// Etapa 3.7 — vídeos: GET /videos (filtros por canal, categoria e ao
// vivo, paginado por cursor) e GET /videos/:id. Mesmas regras do
// /feed: channel e category são slugs; live só aceita 'true'/'false'.
export function buildVideosUrl(opts: {
  channel?: string;
  category?: string;
  live?: boolean;
  cursor?: string;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  if (opts.channel) params.set('channel', opts.channel);
  if (opts.category) params.set('category', opts.category);
  if (opts.live !== undefined) params.set('live', String(opts.live));
  if (opts.cursor) params.set('cursor', opts.cursor);
  params.set('limit', String(opts.limit ?? 20));
  return `/videos?${params.toString()}`;
}

export function fetchVideos(opts: {
  channel?: string;
  category?: string;
  live?: boolean;
  cursor?: string;
  limit?: number;
}): Promise<VideosResponse> {
  return fetchJson<VideosResponse>(buildVideosUrl(opts));
}

export function fetchVideo(id: string): Promise<PublicVideo> {
  return fetchJson<PublicVideo>(`/videos/${encodeURIComponent(id)}`);
}

export function fetchArticles(opts: {
  q?: string;
  category?: string;
  source?: string;
  cursor?: string;
  limit?: number;
}): Promise<ArticlesResponse> {
  return fetchJson<ArticlesResponse>(buildArticlesUrl(opts));
}

// Matéria completa (Etapa 3.8): o detalhe de um artigo, com full_text,
// autor e base de republicação quando o backend coletou o texto. O feed
// continua trazendo só o trecho.
export function fetchArticle(id: string): Promise<PublicArticleDetail> {
  return fetchJson<PublicArticleDetail>(`/articles/${encodeURIComponent(id)}`);
}

export async function fetchSources(): Promise<SourceInfo[]> {
  const data = await fetchJson<{ sources: SourceInfo[] }>('/sources');
  return data.sources;
}

export async function fetchCategories(): Promise<CategoryInfo[]> {
  const data = await fetchJson<{ categories: CategoryInfo[] }>('/categories');
  return data.categories;
}

export async function checkHealth(): Promise<{
  status: string;
  db: string;
  cache: string;
}> {
  return fetchJson('/health');
}

// Notificações Web Push (backend PR #48): assinatura anônima por
// aparelho, sem cadastro. Enquanto as chaves VAPID não estiverem no
// servidor, os endpoints respondem 503 — o front trata graciosamente
// (ver lib/push.ts). O disparo é do backend, pós-classificação, só
// mercado da bola e pré-jogo, com teto de 3 avisos/hora por aparelho.
export function fetchVapidPublicKey(): Promise<{ public_key: string }> {
  return fetchJson<{ public_key: string }>('/push/vapid-public-key');
}

export function postPushSubscription(
  subscription: PushSubscriptionJSON & { user_agent?: string },
): Promise<unknown> {
  return fetchJson('/push/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription),
  });
}

export function deletePushSubscription(
  endpoint: string,
): Promise<{ ok: boolean; removed: number }> {
  return fetchJson<{ ok: boolean; removed: number }>('/push/subscriptions', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
}
