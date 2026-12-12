// run.ts — pipeline da Etapa 2 (classificação + clustering).
//
//   npm run classify [-- --limit N] [--force] [--llm mock|anthropic|none] [--no-cluster]
//   npm run cluster  (só o clustering, sem reclassificar)
//
// Fluxo por artigo:
//   1. regras baratas (config/relevance.json) -> score 0-100;
//   2. se ambíguo e houver LLM: busca ai_cache por hash do conteúdo; se não
//      houver, chama o LLM em lote (respeitando o limite diário de custo);
//      se a API falhar ou não houver chave, valem as regras (llm_fallback,
//      logado) — o sistema nunca quebra por falta de LLM;
//   3. grava article_scores + categorias + espelho em articles.relevance_score.
// Depois: clustering (janela + similaridade de título + entidades) e resumo
// do cluster (regras; LLM quando disponível, com cache).
//
// Uso: tsx src/intelligence/run.ts [--limit N] [--force]
//      [--llm mock|anthropic|none] [--cluster-only] [--no-cluster]

import 'dotenv/config';
import { createHash } from 'node:crypto';
import { loadConfig } from '../config.js';
import { getPool, closePool } from '../db.js';
import {
  queryWithDeadlockRetry,
  READ_DEADLOCK_RETRY_OPTIONS,
  withDeadlockRetry,
} from '../db-retry.js';
import { loadIntelligenceConfig } from './config.js';
import { scoreRelevance, contentHash, isFeedVisible } from './relevance.js';
import { classifyCategories } from './categories.js';
import { rulesSummary, clusterSummary } from './summary.js';
import { clusterArticles, type ClusterInput } from './cluster.js';
import {
  AnthropicClient,
  MockClient,
  estimateTokens,
  costUsd,
  type LlmClient,
  type ClassifyResult,
} from '../llm/client.js';
import {
  getCached,
  putCached,
  spentTodayUsd,
  upsertScores,
  replaceArticleCategoriesBatch,
  getExistingScores,
  getCachedMany,
  type ScoreRow,
} from './store.js';

/** Tamanho dos lotes de gravação da classificação (PR E): 50–100. */
export const CLASSIFY_WRITE_BATCH_SIZE = 50;

/** Progresso da classificação, para o backfill expor em /ingestion/status. */
export interface ClassifyProgress {
  total: number;
  processed: number;
  classified: number;
  skipped: number;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

interface ArticleRow {
  id: string;
  title: string;
  excerpt: string;
  source_slug: string;
  published_at: string | null;
}

function parseArgs(argv: string[]): {
  limit: number;
  force: boolean;
  llmMode: 'auto' | 'mock' | 'anthropic' | 'none';
  clusterOnly: boolean;
  noCluster: boolean;
} {
  const out: {
    limit: number;
    force: boolean;
    llmMode: 'auto' | 'mock' | 'anthropic' | 'none';
    clusterOnly: boolean;
    noCluster: boolean;
  } = { limit: 0, force: false, llmMode: 'auto', clusterOnly: false, noCluster: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--limit') out.limit = Number.parseInt(argv[++i] ?? '0', 10) || 0;
    else if (argv[i] === '--force') out.force = true;
    else if (argv[i] === '--llm') {
      const v = argv[++i];
      if (v === 'mock' || v === 'anthropic' || v === 'none') out.llmMode = v;
      else throw new Error(`--llm invalido: ${v} (use mock|anthropic|none)`);
    } else if (argv[i] === '--cluster-only') out.clusterOnly = true;
    else if (argv[i] === '--no-cluster') out.noCluster = true;
  }
  return out;
}

async function buildLlm(
  mode: 'auto' | 'mock' | 'anthropic' | 'none',
  cfg: ReturnType<typeof loadIntelligenceConfig>,
): Promise<{ client: LlmClient | null; mode: string }> {
  if (mode === 'none') return { client: null, mode: 'none (regras apenas)' };
  if (mode === 'mock') {
    return { client: new MockClient(cfg.relevance, cfg.categories), mode: 'mock' };
  }
  if (mode === 'anthropic' || mode === 'auto') {
    if (!cfg.anthropicApiKey) {
      if (mode === 'anthropic') {
        throw new Error('--llm anthropic exige ANTHROPIC_API_KEY no ambiente');
      }
      log({ level: 'warn', msg: 'llm_sem_chave', detail: 'ANTHROPIC_API_KEY ausente: segue so com regras' });
      return { client: null, mode: 'none (sem chave, regras apenas)' };
    }
    return { client: new AnthropicClient(cfg.anthropicApiKey, cfg.llm), mode: 'anthropic' };
  }
  return { client: null, mode: 'none' };
}

async function classifyAll(
  pool: ReturnType<typeof getPool>,
  cfg: ReturnType<typeof loadIntelligenceConfig>,
  llm: LlmClient | null,
  llmMode: string,
  limit: number,
  force: boolean,
  opts?: { onProgress?: (progress: ClassifyProgress) => void },
): Promise<{ total: number; classified: number; ambiguous: number; llmCalls: number; llmFallbacks: number; skipped: number; spentUsd: number; needsReview: number }> {
  // Leitura pura: deadlock transitório repete a consulta (tentativas
  // curtas). A rodada de classificação NÃO repete inteira — chamaria
  // o LLM de novo (custo); cada statement abaixo repete sozinho
  // (autocommit, upserts idempotentes — ver store.ts).
  const { rows } = await queryWithDeadlockRetry<ArticleRow>(
    pool,
    `SELECT a.id, a.title, a.excerpt, s.slug AS source_slug, a.published_at
       FROM articles a JOIN sources s ON s.id = a.source_id
      ORDER BY a.published_at DESC NULLS LAST`,
    [],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  // PR E: UMA consulta para todos os scores existentes — nada de um
  // getExistingScore por artigo (eram 284 round-trips só nesta fase).
  // Com --force, todos vão para o todo de qualquer jeito: nem consulta.
  const existingHashes = force
    ? new Map<string, string>()
    : await getExistingScores(pool, rows.map((r) => r.id));
  const todo: ArticleRow[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (limit > 0 && todo.length >= limit) break;
    if (!force) {
      const existing = existingHashes.get(row.id);
      if (existing && existing === contentHash(row.title, row.excerpt)) {
        skipped++;
        continue;
      }
    }
    todo.push(row);
  }
  log({ level: 'info', msg: 'classify_start', total: rows.length, todo: todo.length, skipped, llm: llmMode });

  let ambiguous = 0;
  let llmCalls = 0;
  let llmFallbacks = 0;
  let spentUsd = await spentTodayUsd(pool);

  // 1ª passada: regras; separa os ambíguos para o LLM.
  const pending: Array<{ row: ArticleRow; hash: string; score: number; signals: string[] }> = [];
  const results = new Map<string, ScoreRow>();
  for (const row of todo) {
    const hash = contentHash(row.title, row.excerpt);
    const rel = scoreRelevance({ title: row.title, excerpt: row.excerpt, sourceSlug: row.source_slug }, cfg.relevance);
    if (rel.ambiguous) {
      ambiguous++;
      pending.push({ row, hash, score: rel.score, signals: rel.signals });
    } else {
      results.set(row.id, finishWithRules(row, hash, rel.score, rel.signals, cfg));
    }
  }

  // 2ª passada: ambíguos — cache primeiro, LLM em lote depois.
  if (pending.length > 0 && llm) {
    // PR E: UMA consulta para o cache de todos os ambíguos.
    const cachedByHash = await getCachedMany(pool, 'classify', pending.map((p) => p.hash));
    const uncached: typeof pending = [];
    for (const p of pending) {
      const cached = cachedByHash.get(p.hash);
      if (cached) {
        const payload = cached.payload as ClassifyResult;
        results.set(p.row.id, {
          article_id: p.row.id,
          relevance_score: payload.relevance,
          relevance_method: cached.model === 'mock' ? 'mock' : 'llm',
          relevance_signals: [...p.signals, `cache:${cached.model}`],
          primary_category: payload.primaryCategory,
          secondary_categories: payload.secondaryCategories,
          summary: payload.summary || rulesSummary(p.row.title, p.row.excerpt),
          content_hash: p.hash,
        });
      } else {
        uncached.push(p);
      }
    }
    if (uncached.length > 0) {
      const batchSize = cfg.llm.batch_size;
      for (let i = 0; i < uncached.length; i += batchSize) {
        const batch = uncached.slice(i, i + batchSize);
        const estCost = costUsd(
          estimateTokens(JSON.stringify(batch)),
          400,
          cfg.llm.prices_usd_per_mtok,
        );
        if (spentUsd + estCost > cfg.llm.daily_cost_limit_usd) {
          log({ level: 'warn', msg: 'llm_daily_limit_hit', spentUsd, estCost, limit: cfg.llm.daily_cost_limit_usd });
          for (const p of batch) {
            llmFallbacks++;
            results.set(p.row.id, finishWithRules(p.row, p.hash, p.score, [...p.signals, 'llm_limit'], cfg, 'llm_fallback'));
          }
          continue;
        }
        try {
          llmCalls++;
          const { results: llmResults, usage } = await llm.classifyBatch(
            batch.map((p) => ({ articleId: p.row.id, title: p.row.title, excerpt: p.row.excerpt })),
          );
          spentUsd += usage.costUsd;
          for (const p of batch) {
            const r = llmResults.get(p.row.id);
            if (!r) {
              llmFallbacks++;
              results.set(p.row.id, finishWithRules(p.row, p.hash, p.score, [...p.signals, 'llm_sem_resultado'], cfg, 'llm_fallback'));
              continue;
            }
            const method = usage.model === 'mock' ? 'mock' : 'llm';
            results.set(p.row.id, {
              article_id: p.row.id,
              relevance_score: r.relevance,
              relevance_method: method,
              relevance_signals: [...p.signals, `llm:${usage.model}`],
              primary_category: r.primaryCategory,
              secondary_categories: r.secondaryCategories,
              summary: r.summary || rulesSummary(p.row.title, p.row.excerpt),
              content_hash: p.hash,
            });
            await putCached(pool, 'classify', p.hash, r, usage.model, usage.tokensInput, usage.tokensOutput, usage.costUsd);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log({ level: 'error', msg: 'llm_batch_error', error: msg, batch: batch.length });
          for (const p of batch) {
            llmFallbacks++;
            results.set(p.row.id, finishWithRules(p.row, p.hash, p.score, [...p.signals, 'llm_error'], cfg, 'llm_fallback'));
          }
        }
      }
    }
  } else if (pending.length > 0) {
    // Sem LLM: ambíguos ficam com o score das regras (fallback explícito).
    for (const p of pending) {
      llmFallbacks++;
      results.set(p.row.id, finishWithRules(p.row, p.hash, p.score, [...p.signals, 'sem_llm'], cfg, 'llm_fallback'));
    }
  }

  // PR E: gravação em lotes de 50 (2 statements por lote: upsert de
  // scores + categorias) — eram 2 round-trips POR ARTIGO (568 no deploy
  // de 284 artigos). O onProgress alimenta o `backfill` de
  // GET /ingestion/status enquanto o lote grava.
  const scores = [...results.values()];
  let written = 0;
  opts?.onProgress?.({ total: rows.length, processed: skipped, classified: 0, skipped });
  for (let i = 0; i < scores.length; i += CLASSIFY_WRITE_BATCH_SIZE) {
    const batch = scores.slice(i, i + CLASSIFY_WRITE_BATCH_SIZE);
    await upsertScores(pool, batch);
    await replaceArticleCategoriesBatch(
      pool,
      batch.map((s) => ({
        articleId: s.article_id,
        primary: s.primary_category,
        secondary: s.secondary_categories,
      })),
    );
    written += batch.length;
    opts?.onProgress?.({
      total: rows.length,
      processed: skipped + written,
      classified: written,
      skipped,
    });
  }
  // Artigos na zona cinzenta 30–49: marcados para revisão (a flag
  // needs_review em article_scores é mantida por trigger na escrita).
  const needsReview = [...results.values()].filter(
    (s) => s.relevance_score >= 30 && s.relevance_score <= 49,
  ).length;
  const stats = {
    total: rows.length,
    classified: results.size,
    ambiguous,
    llmCalls,
    llmFallbacks,
    skipped,
    spentUsd: Math.round(spentUsd * 1e6) / 1e6,
    needsReview,
  };
  log({ level: 'info', msg: 'classify_done', ...stats });
  return stats;
}

function finishWithRules(
  row: ArticleRow,
  hash: string,
  score: number,
  signals: string[],
  cfg: ReturnType<typeof loadIntelligenceConfig>,
  method: ScoreRow['relevance_method'] = 'rules',
): ScoreRow {
  const relevant = isFeedVisible(score, cfg.relevance);
  // Nomes do elenco para a regra de desempenho de jogador -> Jogo
  // (config/squad.json, só `squad`; alvos de mercado não contam).
  const cats = classifyCategories(row.title, row.excerpt, relevant, cfg.categories, cfg.squad.squad);
  return {
    article_id: row.id,
    relevance_score: score,
    relevance_method: method,
    relevance_signals: signals,
    primary_category: cats.primary,
    secondary_categories: cats.secondary,
    summary: rulesSummary(row.title, row.excerpt),
    content_hash: hash,
  };
}

async function runClustering(
  pool: ReturnType<typeof getPool>,
  cfg: ReturnType<typeof loadIntelligenceConfig>,
  llm: LlmClient | null,
): Promise<{ clusters: number; articles: number; multi: number }> {
  // As leituras iniciais da rodada ficam sem retry próprio de
  // propósito: estão dentro desta repetição da rodada inteira.
  // A transação que apaga e reinsere article_clusters pode fechar
  // ciclo de locks com a ingestão inserindo vínculos em paralelo
  // (mesma família do deadlock do fulltext, auditoria da PR #60).
  // Repetir a rodada inteira é idempotente: relê o estado atual,
  // os resumos vêm do cache e o resultado final é o mesmo.
  return withDeadlockRetry(() => runClusteringOnce(pool, cfg, llm));
}

async function runClusteringOnce(
  pool: ReturnType<typeof getPool>,
  cfg: ReturnType<typeof loadIntelligenceConfig>,
  llm: LlmClient | null,
): Promise<{ clusters: number; articles: number; multi: number }> {
  const { rows } = await pool.query<ArticleRow & { relevance: number }>(
    `SELECT a.id, a.title, a.excerpt, s.slug AS source_slug, a.published_at,
            COALESCE(sc.relevance_score, 0) AS relevance
       FROM articles a
       JOIN sources s ON s.id = a.source_id
       LEFT JOIN article_scores sc ON sc.article_id = a.id
      ORDER BY a.published_at ASC`,
  );
  const inputs: ClusterInput[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    excerpt: r.excerpt,
    publishedAt: r.published_at ? new Date(r.published_at) : null,
    relevance: r.relevance,
  }));
  const groups = clusterArticles(inputs, cfg.clustering, cfg.relevance.signals.persons);
  const multi = groups.filter((g) => g.members.length > 1).length;
  log({ level: 'info', msg: 'cluster_computed', articles: inputs.length, clusters: groups.length, multi });

  // Reaproveita o id do cluster quando o conjunto de membros é idêntico.
  const { rows: existing } = await pool.query<{ cluster_id: string; article_id: string }>(
    'SELECT cluster_id, article_id FROM article_clusters',
  );
  const bySignature = new Map<string, string>();
  const membersByCluster = new Map<string, string[]>();
  for (const e of existing) {
    const list = membersByCluster.get(e.cluster_id) ?? [];
    list.push(e.article_id);
    membersByCluster.set(e.cluster_id, list);
  }
  for (const [cid, members] of membersByCluster) {
    bySignature.set([...members].sort().join(','), cid);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM article_clusters WHERE article_id = ANY($1)', [
      inputs.map((a) => a.id),
    ]);
    for (const g of groups) {
      const signature = [...g.members.map((m) => m.id)].sort().join(',');
      const memberRows = g.members.map((m) => {
        const full = rows.find((r) => r.id === m.id);
        return { title: full?.title ?? '', excerpt: full?.excerpt ?? '' };
      });
      const repIdx = g.members.findIndex((m) => m.id === g.representative.id);
      let summary = clusterSummary(memberRows, repIdx);
      if (g.members.length > 1 && llm) {
        const sumHash = createHash('sha256')
          .update(`summarize|${memberRows.map((m) => `${m.title}\n${m.excerpt}`).join('\n---\n')}`)
          .digest('hex');
        const cached = await getCached(pool, 'summarize', sumHash);
        if (cached) {
          summary = String((cached.payload as { summary?: string }).summary ?? summary);
        } else {
          try {
            const llmSummary = await llm.summarizeCluster(memberRows);
            if (llmSummary.trim()) {
              summary = llmSummary;
              await putCached(pool, 'summarize', sumHash, { summary }, llm.name === 'mock' ? 'mock' : cfg.llm.model, 0, 0, 0);
            }
          } catch (err) {
            log({ level: 'warn', msg: 'cluster_summary_llm_error', error: String(err) });
          }
        }
      }
      const existingId = bySignature.get(signature);
      let clusterId = existingId;
      if (clusterId) {
        await client.query(
          'UPDATE clusters SET representative_article_id = $2, title = $3, summary = $4 WHERE id = $1',
          [clusterId, g.representative.id, g.representative.title, summary],
        );
      } else {
        const created = await client.query<{ id: string }>(
          'INSERT INTO clusters (representative_article_id, title, summary) VALUES ($1,$2,$3) RETURNING id',
          [g.representative.id, g.representative.title, summary],
        );
        clusterId = created.rows[0].id;
      }
      for (const m of g.members) {
        await client.query(
          'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [m.id, clusterId],
        );
      }
    }
    await client.query(
      'DELETE FROM clusters WHERE id NOT IN (SELECT cluster_id FROM article_clusters)',
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  const stats = { clusters: groups.length, articles: inputs.length, multi };
  log({ level: 'info', msg: 'cluster_done', ...stats });
  return stats;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const appConfig = loadConfig();
  const cfg = loadIntelligenceConfig();
  const pool = getPool(appConfig.databaseUrl);
  const { client: llm, mode } = await buildLlm(args.llmMode, cfg);
  log({ level: 'info', msg: 'etapa2_start', llm: mode, args });
  try {
    if (!args.clusterOnly) {
      await classifyAll(pool, cfg, llm, mode, args.limit, args.force);
    }
    if (!args.noCluster) {
      await runClustering(pool, cfg, llm);
    }
  } finally {
    await closePool();
  }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(JSON.stringify({ level: 'error', msg: 'etapa2_fatal', err: String(err) }));
    process.exit(1);
  });
}

export { classifyAll, runClustering };

/**
 * Classifica só os artigos ainda sem `article_scores` (ou com conteúdo
 * mudado), reutilizando o classificador existente. Idempotente: a 2ª
 * execução seguida classifica 0 (tudo já tem score com o mesmo hash).
 *
 * Só regras por padrão: o LLM entra apenas em modo 'auto' quando há
 * ANTHROPIC_API_KEY configurada — e, mesmo assim, só para os ambíguos e
 * dentro do teto diário (LLM_DAILY_COST_LIMIT_USD, padrão US$ 1,00);
 * sem chave ou com o teto atingido, os ambíguos ficam com o score das
 * regras (llm_fallback, logado). Usado pelo POST /ingest em segundo
 * plano (ao fim de cada rodada) e pelo backfill de classificação no
 * deploy (src/migrate.ts).
 */
export async function classifyUnscored(
  pool: ReturnType<typeof getPool>,
  opts?: { onProgress?: (progress: ClassifyProgress) => void },
): Promise<{
  total: number;
  classified: number;
  ambiguous: number;
  llmCalls: number;
  llmFallbacks: number;
  skipped: number;
  spentUsd: number;
  needsReview: number;
}> {
  const cfg = loadIntelligenceConfig();
  const { client: llm, mode } = await buildLlm('auto', cfg);
  return classifyAll(pool, cfg, llm, mode, 0, false, opts);
}
