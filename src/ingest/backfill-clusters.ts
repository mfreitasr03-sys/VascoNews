// backfill-clusters.ts — backfill de clusters de 1 (singletons).
//
//   npm run backfill:clusters            (execução manual avulsa)
//   npm run migrate                      (roda o backfill no deploy)
//
// Roda em TODO deploy, integrado ao src/migrate.ts (o startCommand do
// Render é `node dist/migrate.js && ...`): pega os artigos ingeridos
// entre o merge da PR e o deploy, sem depender de execução manual.
//
// Para cada artigo ACIMA do corte de relevância (config/relevance.json:
// feed_cutoff) que ainda não pertence a nenhum cluster, cria um cluster de
// 1 artigo (representante = o próprio artigo). Artigos abaixo do corte
// ficam sem cluster — continuam fora do /feed, mas NÃO são apagados.
//
// Idempotente: só toca artigos sem vínculo em article_clusters; rodar de
// novo após o primeiro backfill cria 0 clusters.
//
// Motivo: antes desta correção, a ingestão só criava cluster quando o
// artigo tinha um par similar (Jaccard >= 0,85 em 48h); artigos isolados
// ficavam sem cluster e o /feed (que só mostra clusters) ficava vazio.
// Em produção, em 2026-12-08: 284 artigos, 0 clusters, /feed vazio.
//
// Limitação conhecida: dois artigos acima do corte, sem cluster e com
// títulos similares entre si ficam com singletons separados neste backfill
// (não são agrupados); o reagrupamento em lote (`npm run cluster`, Etapa 2)
// os une na próxima execução, e novas ingestões já agrupam pares do mesmo
// fato no momento da inserção — desde a PR (C) pela regra de clustering
// (config/clustering.json: título >= 0,5, ou nome próprio compartilhado
// com título >= 0,25, janela 72h), não mais só pelo limiar de dedup
// (0,85, 48h). O limiar de DEDUP em si NÃO mudou.

import 'dotenv/config';
import type pg from 'pg';
import { loadConfig } from '../config.js';
import { getPool, closePool } from '../db.js';
import { loadIntelligenceConfig } from '../intelligence/config.js';
import { createSingletonClusters } from './run.js';

/** Tamanho dos lotes de criação de singletons (PR E): 50–100. */
export const SINGLETON_CLUSTER_BATCH_SIZE = 100;

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

export interface BackfillStats {
  examined: number;
  created: number;
}

/** Cria singletons para os artigos acima do corte e sem cluster. */
export async function backfillSingletonClusters(
  pool: pg.Pool,
  cutoff: number,
): Promise<BackfillStats> {
  const { rows } = await pool.query<{ id: string; title: string }>(
    `SELECT a.id, a.title
       FROM articles a
       LEFT JOIN article_scores sc ON sc.article_id = a.id
      WHERE NOT EXISTS (
        SELECT 1 FROM article_clusters ac WHERE ac.article_id = a.id
      )
        AND COALESCE(sc.relevance_score, 0) >= $1
      ORDER BY a.published_at ASC NULLS LAST, a.id ASC`,
    [cutoff],
  );
  // PR E: criação em lotes de 100 (2 statements por lote) — eram 2
  // round-trips POR ARTIGO (2 x 58 no deploy de referência).
  let created = 0;
  for (let i = 0; i < rows.length; i += SINGLETON_CLUSTER_BATCH_SIZE) {
    const batch = rows.slice(i, i + SINGLETON_CLUSTER_BATCH_SIZE);
    created += (await createSingletonClusters(pool, batch)).length;
  }
  return { examined: rows.length, created };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const intel = loadIntelligenceConfig();
  const cutoff = intel.relevance.feed_cutoff;
  const pool = getPool(config.databaseUrl);
  log({ level: 'info', msg: 'backfill_start', cutoff });
  try {
    const stats = await backfillSingletonClusters(pool, cutoff);
    log({ level: 'info', msg: 'backfill_done', cutoff, ...stats });
  } finally {
    await closePool();
  }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch(async (err) => {
    console.error(JSON.stringify({ level: 'error', msg: 'backfill_fatal', err: String(err) }));
    await closePool();
    process.exit(1);
  });
}
