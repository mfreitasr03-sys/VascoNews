// youtube-api.ts — enriquecimento de vídeos via YouTube Data API v3 (Etapa 3.7).
//
// SÓ enriquece: duração, ao-vivo e embed permitido (videos.list,
// part=contentDetails,snippet,status). A COLETA é por RSS
// (src/ingest/youtube-rss.ts) — a API nunca lista vídeos de canal
// (search.list custa 100 unidades por chamada e é proibido pelo desenho
// da Etapa 3.7; playlistItems também não é usado para listar, só
// videos.list para enriquecer os vídeos já coletados).
//
// CUSTO: videos.list = 1 unidade por chamada, até 50 vídeos por
// chamada. Sem YOUTUBE_API_KEY, ZERO chamadas (o enriquecimento nem
// roda). O teto diário vem de config/youtube.json
// (daily_quota_limit_units, padrão 10.000) com override por env
// YOUTUBE_DAILY_QUOTA_LIMIT_UNITS, e o uso do dia é persistido na
// tabela youtube_api_quota (não só em memória) para sobreviver a
// restarts e deploys. Sem cota restante, o enriquecimento é pulado
// com log — a ingestão nunca falha por causa dele.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { userAgent } from '../robots.js';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

/** Até 50 vídeos por chamada de videos.list (limite da API). */
export const VIDEOS_LIST_BATCH_SIZE = 50;
/** videos.list: 1 unidade de cota por chamada. */
export const VIDEOS_LIST_COST_UNITS = 1;

export interface YoutubeApiConfig {
  dailyQuotaLimitUnits: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadYoutubeApiConfig(configPath?: string): YoutubeApiConfig {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const file = configPath ?? process.env.YOUTUBE_CONFIG_PATH ?? path.join(root, 'config', 'youtube.json');
  let limit = 10000;
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      daily_quota_limit_units?: number;
    };
    if (typeof doc.daily_quota_limit_units === 'number' && doc.daily_quota_limit_units > 0) {
      limit = doc.daily_quota_limit_units;
    }
  } catch {
    // Sem o arquivo, vale o padrão (10.000) — o enriquecimento sem
    // chave nem roda, e com chave o teto padrão protege a cota.
    limit = 10000;
  }
  return {
    dailyQuotaLimitUnits: envInt('YOUTUBE_DAILY_QUOTA_LIMIT_UNITS', limit),
  };
}

/** Unidades já consumidas hoje (UTC, dia corrido). */
export async function getQuotaUsedToday(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ units_used: string }>(
    'SELECT units_used FROM youtube_api_quota WHERE usage_date = CURRENT_DATE',
  );
  return Number(rows[0]?.units_used ?? 0);
}

/** Soma unidades ao uso do dia (upsert por data). */
export async function addQuotaUsage(pool: pg.Pool, units: number): Promise<void> {
  if (units <= 0) return;
  await pool.query(
    `INSERT INTO youtube_api_quota (usage_date, units_used) VALUES (CURRENT_DATE, $1)
     ON CONFLICT (usage_date) DO UPDATE SET
       units_used = youtube_api_quota.units_used + EXCLUDED.units_used,
       updated_at = now()`,
    [units],
  );
}

/** Unidades restantes hoje (teto - usado, nunca negativo). */
export async function quotaRemainingToday(
  pool: pg.Pool,
  limitUnits: number,
): Promise<number> {
  const used = await getQuotaUsedToday(pool);
  return Math.max(0, limitUnits - used);
}

/** "PT15M33S" -> 933; "PT1H2M3S" -> 3723; "P1DT2H" -> 93600; inválido -> null. */
export function parseIso8601Duration(iso: string | undefined | null): number | null {
  if (!iso) return null;
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const minutes = Number(m[3] ?? 0);
  const seconds = Number(m[4] ?? 0);
  if (!m[1] && !m[2] && !m[3] && !m[4]) return null;
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

export interface VideoEnrichment {
  videoId: string;
  durationSeconds: number | null;
  isLive: boolean | null;
  embedAllowed: boolean | null;
}

interface VideosListResponse {
  items?: Array<{
    id?: string;
    contentDetails?: { duration?: string };
    snippet?: { liveBroadcastContent?: string };
    status?: { embeddable?: boolean };
  }>;
}

type FetchFn = typeof fetch;

/**
 * Uma chamada videos.list (1 unidade de cota) para até 50 vídeos.
 * Devolve o enriquecimento por videoId; vídeos sem item na resposta
 * ficam fora do mapa (o chamador os deixa para a próxima rodada).
 */
export async function fetchVideoDetails(
  apiKey: string,
  videoIds: string[],
  fetchFn: FetchFn = fetch,
): Promise<Map<string, VideoEnrichment>> {
  const out = new Map<string, VideoEnrichment>();
  if (videoIds.length === 0) return out;
  const url =
    `${API_BASE}/videos?part=contentDetails,snippet,status` +
    `&id=${videoIds.map(encodeURIComponent).join(',')}` +
    `&key=${encodeURIComponent(apiKey)}`;
  const res = await fetchFn(url, {
    headers: { 'User-Agent': userAgent() },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`youtube api videos.list ${res.status}`);
  }
  const data = (await res.json()) as VideosListResponse;
  for (const item of data.items ?? []) {
    if (!item.id) continue;
    out.set(item.id, {
      videoId: item.id,
      durationSeconds: parseIso8601Duration(item.contentDetails?.duration),
      isLive:
        item.snippet?.liveBroadcastContent === undefined
          ? null
          : item.snippet.liveBroadcastContent === 'live',
      embedAllowed: item.status?.embeddable ?? null,
    });
  }
  return out;
}

/**
 * Enriquece os vídeos ainda sem duração (os mais recentes primeiro),
 * em lotes de até 50 por chamada, respeitando o teto diário. Cada
 * chamada bem-sucedida soma 1 unidade ao uso do dia. Best-effort:
 * falha da API ou cota zerada só pula o enriquecimento (logado no
 * retorno) — nunca derruba a ingestão.
 */
export async function enrichUnenrichedVideos(
  pool: pg.Pool,
  apiKey: string | undefined,
  opts: {
    limitUnits: number;
    maxVideos?: number;
    fetchFn?: FetchFn;
  },
): Promise<{
  enriched: number;
  calls: number;
  quotaUsed: number;
  skippedNoKey: boolean;
  skippedNoQuota: boolean;
  error?: string;
}> {
  if (!apiKey) {
    return { enriched: 0, calls: 0, quotaUsed: 0, skippedNoKey: true, skippedNoQuota: false };
  }
  const maxVideos = opts.maxVideos ?? 200;
  const { rows } = await pool.query<{ video_id: string }>(
    `SELECT video_id FROM videos
      WHERE duration_seconds IS NULL
      ORDER BY published_at DESC NULLS LAST, id DESC
      LIMIT $1`,
    [maxVideos],
  );
  const ids = rows.map((r) => r.video_id);
  if (ids.length === 0) {
    return { enriched: 0, calls: 0, quotaUsed: 0, skippedNoKey: false, skippedNoQuota: false };
  }
  let enriched = 0;
  let calls = 0;
  let quotaUsed = 0;
  for (let i = 0; i < ids.length; i += VIDEOS_LIST_BATCH_SIZE) {
    const batch = ids.slice(i, i + VIDEOS_LIST_BATCH_SIZE);
    const remaining = await quotaRemainingToday(pool, opts.limitUnits);
    if (remaining < VIDEOS_LIST_COST_UNITS) {
      return { enriched, calls, quotaUsed, skippedNoKey: false, skippedNoQuota: true };
    }
    let details: Map<string, VideoEnrichment>;
    try {
      details = await fetchVideoDetails(apiKey, batch, opts.fetchFn);
    } catch (err) {
      return {
        enriched,
        calls,
        quotaUsed,
        skippedNoKey: false,
        skippedNoQuota: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    calls++;
    quotaUsed += VIDEOS_LIST_COST_UNITS;
    await addQuotaUsage(pool, VIDEOS_LIST_COST_UNITS);
    for (const [videoId, d] of details) {
      const updated = await pool.query(
        `UPDATE videos
            SET duration_seconds = $2, is_live = $3, embed_allowed = $4
          WHERE video_id = $1 AND duration_seconds IS NULL`,
        [videoId, d.durationSeconds, d.isLive, d.embedAllowed],
      );
      enriched += updated.rowCount ?? 0;
    }
  }
  return { enriched, calls, quotaUsed, skippedNoKey: false, skippedNoQuota: false };
}
