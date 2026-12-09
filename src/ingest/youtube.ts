// youtube.ts — ingestão de vídeos via YouTube Data API v3 (caminho ANTIGO).
//
// Sem YOUTUBE_API_KEY: skip gracioso (log + retorno vazio), nunca quebra
// a ingestão. Com chave: busca os vídeos mais recentes de cada canal
// configurado (search.list por channelId) e normaliza como artigo.
// Vídeos entram como artigos com a URL do vídeo; o player é sempre o do
// YouTube (link original), nunca re-hospedamos o conteúdo.
//
// ETAPA 3.7 NÃO USA ESTE MÓDULO: os canais da aba de Vídeos vivem em
// config/youtube.channels.json e são coletados por RSS
// (src/ingest/youtube-rss.ts) para a tabela `videos`; a API só
// enriquece (videos.list — 1 unidade/chamada) em
// src/ingest/youtube-api.ts. Este módulo permanece para as fontes
// type 'youtube' de config/sources.config.json (hoje as 2 inativas) —
// search.list (100 unidades/chamada) é evitado pelo desenho da 3.7.

import { canonicalUrl, urlHash } from './dedup.js';
import { truncateExcerpt } from './rss.js';
import type { NormalizedArticle } from './rss.js';
import { userAgent } from '../robots.js';

export interface YoutubeChannelConfig {
  slug: string;
  name: string;
  channelId: string;
  category: string;
}

const API_BASE = 'https://www.googleapis.com/youtube/v3';

interface SearchListResponse {
  items?: Array<{
    id?: { videoId?: string };
    snippet?: {
      title?: string;
      description?: string;
      publishedAt?: string;
      thumbnails?: { high?: { url?: string }; medium?: { url?: string } };
    };
  }>;
}

export function normalizeYoutubeVideo(
  videoId: string,
  title: string,
  description: string,
  publishedAt: string | undefined,
  thumbnailUrl: string | null,
  maxExcerptChars: number,
): NormalizedArticle {
  const url = canonicalUrl(`https://www.youtube.com/watch?v=${videoId}`);
  return {
    externalId: videoId,
    url,
    urlHash: urlHash(url),
    title: title.trim(),
    excerpt: truncateExcerpt(description, maxExcerptChars),
    imageUrl: thumbnailUrl,
    publishedAt: publishedAt ? new Date(publishedAt) : null,
    lang: 'pt-BR',
    // Vídeo do YouTube não tem autor de matéria: NULL.
    author: null,
    raw: { platform: 'youtube', videoId },
  };
}

export async function fetchYoutubeChannel(
  apiKey: string,
  channel: YoutubeChannelConfig,
  maxExcerptChars: number,
  maxResults = 10,
): Promise<NormalizedArticle[]> {
  const url =
    `${API_BASE}/search?part=snippet&channelId=${encodeURIComponent(channel.channelId)}` +
    `&order=date&type=video&maxResults=${maxResults}&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': userAgent() },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`youtube api ${res.status} channel=${channel.slug}`);
  }
  const data = (await res.json()) as SearchListResponse;
  const out: NormalizedArticle[] = [];
  for (const item of data.items ?? []) {
    const videoId = item.id?.videoId;
    const snippet = item.snippet;
    if (!videoId || !snippet?.title) continue;
    out.push(
      normalizeYoutubeVideo(
        videoId,
        snippet.title,
        snippet.description ?? '',
        snippet.publishedAt,
        snippet.thumbnails?.high?.url ?? snippet.thumbnails?.medium?.url ?? null,
        maxExcerptChars,
      ),
    );
  }
  return out;
}
