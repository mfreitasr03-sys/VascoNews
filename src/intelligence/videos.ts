// videos.ts — classificação de vídeos da Etapa 3.7.
//
// Reutiliza o classificador das notícias (src/intelligence/): as
// mesmas regras de relevância (config/relevance.json), as mesmas
// categorias (config/categories.json, com a regra de desempenho de
// jogador) e o mesmo resumo por regras — sobre título + descrição do
// vídeo. A invalidação é por content_hash (título + descrição), como
// nos artigos: vídeo sem score ou com conteúdo mudado é classificado;
// o resto é pulado.
//
// SÓ REGRAS, por desenho: vídeos ambíguos ficam com o score das
// regras (sinal 'sem_llm'), sem chamar o LLM. O LLM dos artigos
// existe para decidir a zona cinzenta de matérias; títulos de vídeo
// costumam ser decisivos (título com "Vasco" já soma 70+), e o custo
// de classificar cada vídeo novo por LLM não se justifica no MVP da
// aba. Se um dia fizer sentido, o caminho é o mesmo do
// classifyUnscored (ai_cache + teto diário) — ver docs/DECISOES.md.
//
// Corte do feed: o mesmo feed_cutoff das notícias (50). Vídeo abaixo
// do corte fica oculto no GET /videos, mas NÃO é apagado.

import type pg from 'pg';
import { loadIntelligenceConfig } from './config.js';
import { scoreRelevance, contentHash, isFeedVisible } from './relevance.js';
import { classifyCategories } from './categories.js';
import { rulesSummary } from './summary.js';

export interface VideoScoreRow {
  video_id: string;
  relevance_score: number;
  relevance_method: 'rules' | 'llm' | 'llm_fallback' | 'mock';
  relevance_signals: unknown;
  primary_category: string;
  secondary_categories: string[];
  summary: string;
  content_hash: string;
}

/** Uma única consulta para os scores existentes de N vídeos. */
export async function getExistingVideoScores(
  pool: pg.Pool,
  videoIds: string[],
): Promise<Map<string, string>> {
  if (videoIds.length === 0) return new Map();
  const { rows } = await pool.query<{ video_id: string; content_hash: string }>(
    'SELECT video_id, content_hash FROM video_scores WHERE video_id = ANY($1)',
    [videoIds],
  );
  return new Map(rows.map((r) => [r.video_id, r.content_hash]));
}

/**
 * Upsert multi-linha de scores de vídeo (UM INSERT para o lote).
 * Idêntico ao upsertScores dos artigos (mesmo INSERT ... ON CONFLICT),
 * sem o espelho em articles.relevance_score — vídeos não têm essa
 * coluna legada; o GET /videos lê video_scores por JOIN.
 */
export async function upsertVideoScores(pool: pg.Pool, rows: VideoScoreRow[]): Promise<void> {
  if (rows.length === 0) return;
  const params: unknown[] = [];
  const placeholders = rows
    .map((row, i) => {
      const b = i * 8;
      params.push(
        row.video_id,
        row.relevance_score,
        row.relevance_method,
        JSON.stringify(row.relevance_signals),
        row.primary_category,
        row.secondary_categories,
        row.summary,
        row.content_hash,
      );
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4}::jsonb,$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
    })
    .join(',');
  await pool.query(
    `INSERT INTO video_scores
       (video_id, relevance_score, relevance_method, relevance_signals,
        primary_category, secondary_categories, summary, content_hash)
     VALUES ${placeholders}
     ON CONFLICT (video_id) DO UPDATE SET
       relevance_score = EXCLUDED.relevance_score,
       relevance_method = EXCLUDED.relevance_method,
       relevance_signals = EXCLUDED.relevance_signals,
       primary_category = EXCLUDED.primary_category,
       secondary_categories = EXCLUDED.secondary_categories,
       summary = EXCLUDED.summary,
       content_hash = EXCLUDED.content_hash,
       classified_at = now()`,
    params,
  );
}

/** Tamanho dos lotes de gravação da classificação de vídeos. */
export const VIDEO_CLASSIFY_WRITE_BATCH_SIZE = 50;

export interface VideoClassifyStats {
  total: number;
  classified: number;
  ambiguous: number;
  skipped: number;
}

/**
 * Classifica só os vídeos ainda sem `video_scores` (ou com conteúdo
 * mudado), reutilizando o classificador das notícias. Idempotente: a
 * 2ª execução seguida classifica 0. Só regras (ver o cabeçalho).
 */
export async function classifyUnscoredVideos(
  pool: pg.Pool,
): Promise<VideoClassifyStats> {
  const cfg = loadIntelligenceConfig();
  const { rows } = await pool.query<{
    id: string;
    title: string;
    description: string;
    channel_slug: string;
  }>(
    `SELECT id, title, description, channel_slug FROM videos
      ORDER BY published_at DESC NULLS LAST`,
  );
  const existingHashes = await getExistingVideoScores(
    pool,
    rows.map((r) => r.id),
  );
  const results: VideoScoreRow[] = [];
  let skipped = 0;
  let ambiguous = 0;
  for (const row of rows) {
    const hash = contentHash(row.title, row.description);
    const existing = existingHashes.get(row.id);
    if (existing && existing === hash) {
      skipped++;
      continue;
    }
    const rel = scoreRelevance(
      { title: row.title, excerpt: row.description, sourceSlug: row.channel_slug },
      cfg.relevance,
    );
    if (rel.ambiguous) ambiguous++;
    const relevant = isFeedVisible(rel.score, cfg.relevance);
    const cats = classifyCategories(
      row.title,
      row.description,
      relevant,
      cfg.categories,
      cfg.squad.squad,
    );
    results.push({
      video_id: row.id,
      relevance_score: rel.score,
      relevance_method: 'rules',
      relevance_signals: rel.ambiguous ? [...rel.signals, 'sem_llm'] : rel.signals,
      primary_category: cats.primary,
      secondary_categories: cats.secondary,
      summary: rulesSummary(row.title, row.description),
      content_hash: hash,
    });
  }
  for (let i = 0; i < results.length; i += VIDEO_CLASSIFY_WRITE_BATCH_SIZE) {
    await upsertVideoScores(pool, results.slice(i, i + VIDEO_CLASSIFY_WRITE_BATCH_SIZE));
  }
  return { total: rows.length, classified: results.length, ambiguous, skipped };
}
