// store.ts — persistência da Etapa 2 em Postgres (nunca só em memória).
//
//   ai_cache:       cache por hash do conteúdo (kind + content_hash únicos).
//   article_scores: classificação por artigo + espelho de relevance_score
//                   em articles (0-1, compatível com a Etapa 1).
//   spentTodayUsd:  soma do custo real de LLM do dia (ai_cache) — alimenta o
//                   limite diário configurável.

import type pg from 'pg';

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
  const { rows } = await pool.query<{ payload: unknown; model: string; cost_usd: string }>(
    'SELECT payload, model, cost_usd FROM ai_cache WHERE kind = $1 AND content_hash = $2',
    [kind, contentHash],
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
  await pool.query(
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
  const { rows } = await pool.query<{ total: string | null }>(
    `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ai_cache
      WHERE created_at >= date_trunc('day', now())
        AND model <> 'mock' AND cost_usd > 0`,
  );
  return Number(rows[0]?.total ?? 0);
}

export async function upsertScore(pool: pg.Pool, row: ScoreRow): Promise<void> {
  await pool.query(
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
  await pool.query('UPDATE articles SET relevance_score = $2 WHERE id = $1', [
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
  const { rows } = await pool.query<{ id: string; slug: string }>(
    'SELECT id, slug FROM categories WHERE slug = ANY($1)',
    [slugs],
  );
  const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
  const ids = slugs.map((s) => bySlug.get(s)).filter((id): id is string => Boolean(id));
  await pool.query('DELETE FROM article_categories WHERE article_id = $1', [articleId]);
  for (const id of ids) {
    await pool.query(
      'INSERT INTO article_categories (article_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [articleId, id],
    );
  }
}

export async function getExistingScore(
  pool: pg.Pool,
  articleId: string,
): Promise<{ content_hash: string } | null> {
  const { rows } = await pool.query<{ content_hash: string }>(
    'SELECT content_hash FROM article_scores WHERE article_id = $1',
    [articleId],
  );
  return rows[0] ?? null;
}
