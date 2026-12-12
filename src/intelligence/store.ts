// store.ts — persistência da Etapa 2 em Postgres (nunca só em memória).
//
//   ai_cache:       cache por hash do conteúdo (kind + content_hash únicos).
//   article_scores: classificação por artigo + espelho de relevance_score
//                   em articles (0-1, compatível com a Etapa 1).
//   spentTodayUsd:  soma do custo real de LLM do dia (ai_cache) — alimenta o
//                   limite diário configurável.

import type pg from 'pg';
import { queryWithDeadlockRetry, READ_DEADLOCK_RETRY_OPTIONS } from '../db-retry.js';

export interface ScoreRow {
  article_id: string;
  relevance_score: number;
  relevance_method: 'rules' | 'llm' | 'llm_fallback' | 'mock';
  relevance_signals: unknown;
  primary_category: string;
  secondary_categories: string[];
  summary: string;
  content_hash: string;
}

export async function getCached(
  pool: pg.Pool,
  kind: 'classify' | 'summarize',
  contentHash: string,
): Promise<{ payload: unknown; model: string; cost_usd: number } | null> {
  const { rows } = await queryWithDeadlockRetry<{ payload: unknown; model: string; cost_usd: string }>(
    pool,
    'SELECT payload, model, cost_usd FROM ai_cache WHERE kind = $1 AND content_hash = $2',
    [kind, contentHash],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  if (!rows[0]) return null;
  return {
    payload: rows[0].payload,
    model: rows[0].model,
    cost_usd: Number(rows[0].cost_usd),
  };
}

export async function putCached(
  pool: pg.Pool,
  kind: 'classify' | 'summarize',
  contentHash: string,
  payload: unknown,
  model: string,
  tokensInput: number,
  tokensOutput: number,
  costUsd: number,
): Promise<void> {
  await queryWithDeadlockRetry(pool,
    `INSERT INTO ai_cache (kind, content_hash, payload, model, tokens_input, tokens_output, cost_usd)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7)
     ON CONFLICT (kind, content_hash) DO UPDATE SET
       payload = EXCLUDED.payload, model = EXCLUDED.model,
       tokens_input = EXCLUDED.tokens_input, tokens_output = EXCLUDED.tokens_output,
       cost_usd = EXCLUDED.cost_usd, created_at = now()`,
    [kind, contentHash, JSON.stringify(payload), model, tokensInput, tokensOutput, costUsd],
  );
}

/** Custo real de LLM gasto hoje (UTC, dia corrido) — só linhas com model != 'mock'. */
export async function spentTodayUsd(pool: pg.Pool): Promise<number> {
  const { rows } = await queryWithDeadlockRetry<{ total: string | null }>(
    pool,
    `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ai_cache
      WHERE created_at >= date_trunc('day', now())
        AND model <> 'mock' AND cost_usd > 0`,
    [],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return Number(rows[0]?.total ?? 0);
}

export async function upsertScore(pool: pg.Pool, row: ScoreRow): Promise<void> {
  await queryWithDeadlockRetry(pool,
    `INSERT INTO article_scores
       (article_id, relevance_score, relevance_method, relevance_signals,
        primary_category, secondary_categories, summary, content_hash)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
     ON CONFLICT (article_id) DO UPDATE SET
       relevance_score = EXCLUDED.relevance_score,
       relevance_method = EXCLUDED.relevance_method,
       relevance_signals = EXCLUDED.relevance_signals,
       primary_category = EXCLUDED.primary_category,
       secondary_categories = EXCLUDED.secondary_categories,
       summary = EXCLUDED.summary,
       content_hash = EXCLUDED.content_hash,
       classified_at = now()`,
    [
      row.article_id,
      row.relevance_score,
      row.relevance_method,
      JSON.stringify(row.relevance_signals),
      row.primary_category,
      row.secondary_categories,
      row.summary,
      row.content_hash,
    ],
  );
  // Espelho em articles.relevance_score (0-1, coluna da Etapa 1).
  await queryWithDeadlockRetry(pool, 'UPDATE articles SET relevance_score = $2 WHERE id = $1', [
    row.article_id,
    row.relevance_score / 100,
  ]);
}

/** Substitui as categorias do artigo pelas classificadas (principal + secundárias). */
export async function replaceArticleCategories(
  pool: pg.Pool,
  articleId: string,
  primarySlug: string,
  secondarySlugs: string[],
): Promise<void> {
  const slugs = [primarySlug, ...secondarySlugs];
  const { rows } = await queryWithDeadlockRetry<{ id: string; slug: string }>(
    pool,
    'SELECT id, slug FROM categories WHERE slug = ANY($1)',
    [slugs],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
  const ids = slugs.map((s) => bySlug.get(s)).filter((id): id is string => Boolean(id));
  await queryWithDeadlockRetry(pool, 'DELETE FROM article_categories WHERE article_id = $1', [articleId]);
  for (const id of ids) {
    await queryWithDeadlockRetry(pool,
      'INSERT INTO article_categories (article_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [articleId, id],
    );
  }
}

export async function getExistingScore(
  pool: pg.Pool,
  articleId: string,
): Promise<{ content_hash: string } | null> {
  const { rows } = await queryWithDeadlockRetry<{ content_hash: string }>(
    pool,
    'SELECT content_hash FROM article_scores WHERE article_id = $1',
    [articleId],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Variantes em LOTE (PR E): o backfill de classificação de 284 artigos
// levava ~5 min no deploy porque classifyAll fazia ~850 round-trips
// sequenciais (1 getExistingScore + 1 upsertScore + 1 replaceArticleCategories
// por artigo). As funções abaixo fazem o mesmo trabalho com 1 consulta
// por fase, em lotes de 50–100: o chamador fatia (slice) e chama uma vez
// por lote. A semântica é idêntica às de 1 artigo (mesmo INSERT ...
// ON CONFLICT, mesmo espelho em articles, mesma trigger needs_review).
// As de 1 artigo continuam existindo (testes e outros caminhos as usam).
// ---------------------------------------------------------------------------

/** Uma única consulta para os scores existentes de N artigos. */
export async function getExistingScores(
  pool: pg.Pool,
  articleIds: string[],
): Promise<Map<string, string>> {
  if (articleIds.length === 0) return new Map();
  const { rows } = await queryWithDeadlockRetry<{ article_id: string; content_hash: string }>(
    pool,
    'SELECT article_id, content_hash FROM article_scores WHERE article_id = ANY($1)',
    [articleIds],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return new Map(rows.map((r) => [r.article_id, r.content_hash]));
}

/** Uma única consulta para o cache de LLM de N hashes (só os ambíguos). */
export async function getCachedMany(
  pool: pg.Pool,
  kind: 'classify' | 'summarize',
  contentHashes: string[],
): Promise<Map<string, { payload: unknown; model: string; cost_usd: number }>> {
  if (contentHashes.length === 0) return new Map();
  const { rows } = await queryWithDeadlockRetry<{
    content_hash: string;
    payload: unknown;
    model: string;
    cost_usd: string;
  }>(
    pool,
    'SELECT content_hash, payload, model, cost_usd FROM ai_cache WHERE kind = $1 AND content_hash = ANY($2)',
    [kind, contentHashes],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return new Map(
    rows.map((r) => [
      r.content_hash,
      { payload: r.payload, model: r.model, cost_usd: Number(r.cost_usd) },
    ]),
  );
}

function scoreInsertValues(rows: ScoreRow[]): { placeholders: string; params: unknown[] } {
  const params: unknown[] = [];
  const placeholders = rows
    .map((row, i) => {
      const b = i * 8;
      params.push(
        row.article_id,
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
  return { placeholders, params };
}

/**
 * Upsert multi-linha de scores (UM INSERT para o lote) + espelho em
 * articles.relevance_score (UM UPDATE com VALUES). Idêntico ao upsertScore
 * de 1 artigo, só que em lote.
 */
export async function upsertScores(pool: pg.Pool, rows: ScoreRow[]): Promise<void> {
  if (rows.length === 0) return;
  const { placeholders, params } = scoreInsertValues(rows);
  await queryWithDeadlockRetry(pool,
    `INSERT INTO article_scores
       (article_id, relevance_score, relevance_method, relevance_signals,
        primary_category, secondary_categories, summary, content_hash)
     VALUES ${placeholders}
     ON CONFLICT (article_id) DO UPDATE SET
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
  // Espelho em articles.relevance_score (0-1, coluna da Etapa 1).
  // Os casts são obrigatórios: numa tabela derivada de VALUES o
  // Postgres não infere o tipo dos parâmetros (viram text) e
  // `a.id = v.id` falharia com "operator does not exist: uuid = text".
  const mirrorParams: unknown[] = [];
  const mirrorValues = rows
    .map((row, i) => {
      mirrorParams.push(row.article_id, row.relevance_score / 100);
      return `($${i * 2 + 1}::uuid,$${i * 2 + 2}::numeric)`;
    })
    .join(',');
  await queryWithDeadlockRetry(pool,
    `UPDATE articles a SET relevance_score = v.score
       FROM (VALUES ${mirrorValues}) AS v(id, score)
      WHERE a.id = v.id`,
    mirrorParams,
  );
}

/**
 * Substitui as categorias de N artigos em lote: UM SELECT para os ids de
 * todas as slugs, UM DELETE para todos os artigos do lote e UM INSERT
 * multi-linha com os pares (artigo, categoria). Idêntico ao
 * replaceArticleCategories de 1 artigo, só que em lote.
 */
export async function replaceArticleCategoriesBatch(
  pool: pg.Pool,
  entries: Array<{ articleId: string; primary: string; secondary: string[] }>,
): Promise<void> {
  if (entries.length === 0) return;
  const allSlugs = [...new Set(entries.flatMap((e) => [e.primary, ...e.secondary]))];
  const { rows } = await queryWithDeadlockRetry<{ id: string; slug: string }>(
    pool,
    'SELECT id, slug FROM categories WHERE slug = ANY($1)',
    [allSlugs],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
  const pairs: Array<[string, string]> = [];
  for (const e of entries) {
    const ids = [e.primary, ...e.secondary]
      .map((s) => bySlug.get(s))
      .filter((id): id is string => Boolean(id));
    for (const id of ids) pairs.push([e.articleId, id]);
  }
  await queryWithDeadlockRetry(pool, 'DELETE FROM article_categories WHERE article_id = ANY($1)', [
    entries.map((e) => e.articleId),
  ]);
  if (pairs.length === 0) return;
  const params: unknown[] = [];
  const values = pairs
    .map(([articleId, categoryId], i) => {
      params.push(articleId, categoryId);
      return `($${i * 2 + 1},$${i * 2 + 2})`;
    })
    .join(',');
  await queryWithDeadlockRetry(pool,
    `INSERT INTO article_categories (article_id, category_id) VALUES ${values} ON CONFLICT DO NOTHING`,
    params,
  );
}
