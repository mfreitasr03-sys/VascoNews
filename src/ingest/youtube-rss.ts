// youtube-rss.ts — coleta de vídeos pelo RSS público do canal (Etapa 3.7).
//
// Feed oficial do YouTube por canal:
//   https://www.youtube.com/feeds/videos.xml?channel_id=<id>
// (no máximo 15 vídeos por feed). O parser é o mesmo rss-parser dos
// feeds de notícias, com campos extras para o Atom do YouTube:
// yt:videoId, yt:channelId e media:group (miniatura e descrição vivem
// dentro de media:group — media:thumbnail e media:description).
//
// ROBOTS.TXT — DECISÃO DOCUMENTADA: o robots.txt do YouTube
// (User-agent: *) traz `Disallow: /feeds/videos.xml`. Esse feed é o
// mecanismo OFICIAL e público de assinatura de canal do YouTube
// (publicado para agregadores/leitores de feed, não uma página HTML
// raspada), e a coleta foi especificada por Marlon (Etapa 3.7) com os
// canais listados explicitamente em config/youtube.channels.json.
// Por isso a coleta de vídeos NÃO passa pelo checkFeedAllowed genérico
// (que derrubaria todos os canais — ver docs/DECISOES.md, "Etapa 3.7"):
// o ingestor lê só o feed que o próprio YouTube publica para isso,
// exibe só título, descrição curta, miniatura (só a URL) e link
// original, e nunca raspa páginas HTML. Se Marlon preferir a coleta
// 100% via Data API (uploads playlist, sem RSS), o caminho é a chave
// YOUTUBE_API_KEY + playlistItems — sem ela, o RSS é a única coleta.
//
// Sem YOUTUBE_API_KEY, só RSS: duração, ao-vivo e embed ficam null
// (o RSS não os traz) até o enriquecimento (src/ingest/youtube-api.ts).

import Parser from 'rss-parser';
import type pg from 'pg';
import { userAgent } from '../robots.js';
import { truncateExcerpt } from './rss.js';
import { normalizeTitle } from './dedup.js';
import { retentionCutoff } from './retention.js';
import { isVideoTakenDown } from './takedowns.js';
import { queryWithDeadlockRetry, READ_DEADLOCK_RETRY_OPTIONS } from '../db-retry.js';
import { youtubeFeedUrl, type YoutubeChannel } from './youtube-channels.js';

export interface NormalizedVideo {
  videoId: string;
  channelId: string;
  channelSlug: string;
  channelName: string;
  title: string;
  description: string;
  thumbnailUrl: string | null;
  url: string;
  publishedAt: Date | null;
}

const RSS_TIMEOUT_MS =
  Number.parseInt(process.env.RSS_FETCH_TIMEOUT_MS ?? '20000', 10) || 20000;

const parser = new Parser({
  timeout: RSS_TIMEOUT_MS,
  headers: { 'User-Agent': userAgent() },
  customFields: {
    item: [
      ['media:group', 'mediaGroup'],
      ['yt:videoId', 'videoId'],
      ['yt:channelId', 'ytChannelId'],
    ],
  },
});

interface YoutubeMediaGroup {
  'media:thumbnail'?: Array<{ $?: { url?: string } }>;
  'media:description'?: string[];
}

type YoutubeFeedItem = Parser.Item &
  Record<string, unknown> & {
    mediaGroup?: YoutubeMediaGroup;
    videoId?: string;
    ytChannelId?: string;
  };

/** Extrai o videoId de um item do feed (yt:videoId, id ou link). */
export function extractVideoId(item: YoutubeFeedItem): string | null {
  if (typeof item.videoId === 'string' && item.videoId.trim()) {
    return item.videoId.trim();
  }
  if (typeof item.id === 'string') {
    const m = item.id.match(/^yt:video:([0-9A-Za-z_-]{11})$/);
    if (m) return m[1];
  }
  if (typeof item.link === 'string') {
    const watch = item.link.match(/[?&]v=([0-9A-Za-z_-]{11})/);
    if (watch) return watch[1];
    const shorts = item.link.match(/\/shorts\/([0-9A-Za-z_-]{11})/);
    if (shorts) return shorts[1];
  }
  return null;
}

/**
 * Normaliza um item do feed do YouTube. O URL final é SEMPRE o de
 * watch (https://www.youtube.com/watch?v=<id>): o link do item pode
 * vir como /shorts/<id>, e o watch é o link canônico do vídeo.
 * Descrição vazia vira '' (não null): o classificador e o resumo
 * tratam '' como ausência de descrição.
 */
export function normalizeYoutubeRssItem(
  item: YoutubeFeedItem,
  channel: YoutubeChannel,
  maxExcerptChars: number,
): NormalizedVideo | null {
  const videoId = extractVideoId(item);
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!videoId || !title) return null;
  // Segurança: se o feed trouxer o channelId, ele tem que ser o do
  // canal pedido — senão o feed não é do canal configurado.
  if (
    typeof item.ytChannelId === 'string' &&
    item.ytChannelId &&
    item.ytChannelId !== channel.channel_id
  ) {
    return null;
  }
  const mediaDescription = item.mediaGroup?.['media:description']?.[0];
  const rawDescription =
    (typeof mediaDescription === 'string' ? mediaDescription : '') ||
    (typeof item.contentSnippet === 'string' ? item.contentSnippet : '') ||
    (typeof item.content === 'string' ? item.content : '');
  const cleanDescription =
    rawDescription.trim().toLowerCase() === 'null' ||
    rawDescription.trim().toLowerCase() === 'undefined'
      ? ''
      : rawDescription;
  const thumb = item.mediaGroup?.['media:thumbnail']?.[0]?.$?.url ?? null;
  const publishedAt = item.isoDate
    ? new Date(item.isoDate)
    : item.pubDate
      ? new Date(item.pubDate)
      : null;
  return {
    videoId,
    channelId: channel.channel_id,
    channelSlug: channel.slug,
    channelName: channel.name,
    title,
    description: truncateExcerpt(cleanDescription, maxExcerptChars),
    thumbnailUrl: typeof thumb === 'string' && thumb ? thumb : null,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
  };
}

/** Tentativas de fetch do feed (1 + 4 retries) e pausas entre elas. */
export const FEED_MAX_ATTEMPTS = 5;
const FEED_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

/**
 * Erros que valem retry: HTTP 5xx/429 e falhas de rede transitórias.
 * 4xx (ex.: 404, canal removido) NÃO são retentados — o retry só
 * adiaria o erro. O YouTube devolve 503 intermitente por feed (observado
 * de verdade em 2026-12-09: em rodadas seguidas, canais diferentes com 503
 * enquanto os outros retornavam 15 itens; o 503 às vezes persiste por
 * alguns segundos, além das 3 primeiras tentativas) — sem retry, o canal
 * zeraria a rodada e só seria buscado 10 min depois. Por isso 5 tentativas
 * com backoff até 8 s (no máximo ~15 s por canal numa rodada de minutos).
 */
export function isRetryableFeedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = err.message.match(/Status code (\d+)/);
  if (status) {
    const code = Number(status[1]);
    return code === 429 || code >= 500;
  }
  const code = (err as { code?: string }).code;
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED'
  );
}

/** Busca o feed RSS de um canal e retorna os vídeos normalizados. */
export async function fetchYoutubeChannelRss(
  channel: YoutubeChannel,
  maxExcerptChars: number,
): Promise<NormalizedVideo[]> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < FEED_MAX_ATTEMPTS; attempt++) {
    try {
      const feed = await parser.parseURL(youtubeFeedUrl(channel.channel_id));
      const out: NormalizedVideo[] = [];
      for (const item of feed.items ?? []) {
        const normalized = normalizeYoutubeRssItem(item as unknown as YoutubeFeedItem, channel, maxExcerptChars);
        if (normalized) out.push(normalized);
      }
      return out;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFeedError(err) || attempt === FEED_MAX_ATTEMPTS - 1) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, FEED_RETRY_DELAYS_MS[attempt] ?? 2000),
      );
    }
  }
  throw lastErr;
}

/**
 * Dedup por título de vídeo (re-upload): mesmo canal + mesmo título
 * normalizado dentro da janela. Observado de verdade em 2026-12-09:
 * o Canal do Pedrosa publicou "A CONSTRUÇÃO DO VASCO PARA 2027"
 * duas vezes com 17 min de diferença, com video_ids diferentes
 * (V2czhcK7pZo às 03:10:44Z e 7aILLqsxpjQ às 03:27:54Z) — o dedup
 * por video_id (UNIQUE) não pega re-upload, e o /videos mostrava o
 * mesmo título duas vezes seguidas. A janela é a mesma do clustering
 * de artigos (72h, config/clustering.json): mesmo título exato no
 * mesmo canal, num intervalo curto, é o mesmo vídeo republicado — não
 * um vídeo novo (um título idêntico reutilizado meses depois, ex. uma
 * série semanal, continua entrando). Regra: PRIMEIRO VENCE — o segundo
 * é pulado (dup_title) e o primeiro fica; a migration 008 aplica a
 * mesma regra aos duplicados já existentes (apaga o mais novo).
 * Comparação por título EXATO normalizado (não Jaccard): dois vídeos
 * com títulos parecidos mas diferentes são vídeos diferentes.
 */
export const VIDEO_TITLE_DEDUP_WINDOW_HOURS = 72;
export const VIDEO_TITLE_DEDUP_WINDOW_MS =
  VIDEO_TITLE_DEDUP_WINDOW_HOURS * 3600 * 1000;

/**
 * True quando dois vídeos têm o mesmo título normalizado e as datas
 * dentro da janela de dedup (ou as duas sem data: sem published_at não
 * há como provar que são republicação — só contam como duplicados se
 * os dois forem sem data). Um dos dois sem data e o outro com data:
 * nunca é duplicado (a janela não pode ser verificada).
 */
export function isSameTitleWithinWindow(
  aTitle: string,
  aPublishedAt: Date | null,
  bTitle: string,
  bPublishedAt: Date | null,
): boolean {
  const na = normalizeTitle(aTitle);
  const nb = normalizeTitle(bTitle);
  if (!na || na !== nb) return false;
  if (!aPublishedAt && !bPublishedAt) return true;
  if (!aPublishedAt || !bPublishedAt) return false;
  return (
    Math.abs(aPublishedAt.getTime() - bPublishedAt.getTime()) <=
    VIDEO_TITLE_DEDUP_WINDOW_MS
  );
}

/**
 * True quando já existe, no mesmo canal, um vídeo com o mesmo título
 * normalizado dentro da janela de 72h (ou os dois sem data). A busca
 * é por canal + janela de datas no SQL e a comparação do título é em
 * JS (mesmo padrão de findSimilarInWindow em run.ts: o SQL não tem a
 * normalização do normalizeTitle). O volume por canal é minúsculo
 * (o feed traz no máximo 15 vídeos), então o lote de candidatos é
 * pequeno. Concorrência: o loop por canal é sequencial dentro da
 * rodada e as rodadas são serializadas pelo lease da ingestão, então
 * dois re-uploads do mesmo feed não passam juntos pela guarda.
 */
export async function hasSameTitleVideo(
  pool: pg.Pool,
  video: NormalizedVideo,
): Promise<boolean> {
  const titleNorm = normalizeTitle(video.title);
  if (!titleNorm) return false;
  let rows: Array<{ title: string; published_at: Date | null }>;
  if (video.publishedAt) {
    const from = new Date(video.publishedAt.getTime() - VIDEO_TITLE_DEDUP_WINDOW_MS);
    const to = new Date(video.publishedAt.getTime() + VIDEO_TITLE_DEDUP_WINDOW_MS);
    const res = await queryWithDeadlockRetry<{ title: string; published_at: Date | null }>(
      pool,
      `SELECT title, published_at FROM videos
        WHERE channel_slug = $1 AND published_at >= $2 AND published_at <= $3`,
      [video.channelSlug, from, to],
      READ_DEADLOCK_RETRY_OPTIONS,
    );
    rows = res.rows;
  } else {
    const res = await queryWithDeadlockRetry<{ title: string; published_at: Date | null }>(
      pool,
      `SELECT title, published_at FROM videos
        WHERE channel_slug = $1 AND published_at IS NULL`,
      [video.channelSlug],
      READ_DEADLOCK_RETRY_OPTIONS,
    );
    rows = res.rows;
  }
  return rows.some(
    (r) =>
      typeof r.title === 'string' &&
      isSameTitleWithinWindow(
        video.title,
        video.publishedAt,
        r.title,
        r.published_at instanceof Date
          ? r.published_at
          : r.published_at
            ? new Date(r.published_at)
            : null,
      ),
  );
}

/**
 * Grava um vídeo (dedupe por video_id). Mesmo corte de retenção dos
 * artigos: published_at anterior ao corte nem entra (a retenção o
 * removeria na mesma rodada); published_at NULL nunca é cortado.
 * Retirada ativa (política editorial, #21): vídeo retirado NÃO é
 * reimportado ('taken_down'). Dedup por título (re-upload, #22):
 * mesmo canal + mesmo título normalizado dentro de 72h vira
 * 'dup_title' (primeiro vence). Ordem das guardas: too_old →
 * taken_down → dup (mesmo video_id) → dup_title → INSERT (com a
 * trava de takedown no próprio INSERT como rede de segurança).
 */
export async function storeVideo(
  pool: pg.Pool,
  video: NormalizedVideo,
  cutoff: Date = retentionCutoff(30),
): Promise<{ status: 'inserted' | 'dup' | 'too_old' | 'dup_title' | 'taken_down'; id?: string }> {
  if (video.publishedAt && video.publishedAt < cutoff) {
    return { status: 'too_old' };
  }
  // Retirada ativa (política editorial, #21): o vídeo retirado NÃO é
  // reimportado — checada ANTES das guardas de dedup, para preservar
  // a semântica da #21 (reenvio de vídeo retirado conta
  // 'taken_down', não 'dup'). Mesma trava do storeArticle (run.ts):
  // o WHERE NOT EXISTS do próprio INSERT é a rede de segurança final
  // e a desambiguação do rowCount 0 depois (dup ou taken_down) cobre
  // a corrida.
  if (await isVideoTakenDown(pool, video.videoId)) {
    return { status: 'taken_down' };
  }
  // Mesmo video_id já gravado: duplicata por URL ('dup') — antes da
  // guarda de título, porque o reenvio do MESMO vídeo não é re-upload:
  // é o mesmo vídeo, e o precedente (test/videos.test.ts) espera 'dup'.
  const sameId = await queryWithDeadlockRetry(
    pool,
    'SELECT 1 FROM videos WHERE video_id = $1',
    [video.videoId],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  if ((sameId.rowCount ?? 0) > 0) return { status: 'dup' };
  if (await hasSameTitleVideo(pool, video)) {
    return { status: 'dup_title' };
  }
  let inserted;
  try {
    inserted = await queryWithDeadlockRetry<{ id: string }>(
      pool,
      `INSERT INTO videos
         (video_id, channel_id, channel_slug, channel_name, title,
          description, thumbnail_url, url, published_at)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9
        WHERE NOT EXISTS (
          SELECT 1 FROM content_takedowns t
           WHERE t.content_kind = 'video' AND t.content_ref = $1 AND t.status = 'active'
        )
       ON CONFLICT (video_id) DO NOTHING
       RETURNING id`,
      [
        video.videoId,
        video.channelId,
        video.channelSlug,
        video.channelName,
        video.title,
        video.description,
        video.thumbnailUrl,
        video.url,
        video.publishedAt,
      ],
    );
  } catch (err) {
    // Corrida entre rodadas paralelas com o mesmo vídeo: 23505 aqui é
    // duplicata, não erro — mesmo padrão do storeArticle (run.ts).
    if ((err as { code?: string })?.code === '23505') return { status: 'dup' };
    throw err;
  }
  if (inserted.rowCount === 0) {
    if (await isVideoTakenDown(pool, video.videoId)) return { status: 'taken_down' };
    return { status: 'dup' };
  }
  return { status: 'inserted', id: inserted.rows[0].id };
}
