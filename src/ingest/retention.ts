// retention.ts — retenção de artigos (Etapa 3.5).
//
// Remove artigos com published_at mais antigo que DATA_RETENTION_DAYS
// (padrão 30), junto com seus registros dependentes. DELETE direto, sem
// arquivo: os artigos são reingeríveis das fontes, então não há perda
// irreversível de conteúdo — só some do banco local o que já saiu da
// janela de interesse do feed.
//
// Dependentes (ver db/migrations/001_init.sql e 002_intelligence.sql):
//   - article_scores, article_categories, article_clusters e favorites
//     referenciam articles(id) ON DELETE CASCADE — o DELETE em articles
//     já os removeria sozinho. Mesmo assim eles são apagados
//     explicitamente antes, para que o resultado conte quantos registros
//     de cada tabela foram removidos (auditoria do log).
//   - clusters: representative_article_id é ON DELETE SET NULL, então um
//     cluster sobrevive à remoção do seu representante. Clusters que
//     ficam SEM nenhum artigo (nenhuma linha em article_clusters) são
//     órfãos e são removidos; clusters que ainda têm membros permanecem,
//     mesmo sem representante.
//   - Artigos com published_at NULL nunca são removidos (não dá para
//     julgar a idade deles).
//   - Etapa 3.7: vídeos (tabela videos + video_scores) seguem a MESMA
//     regra — published_at anterior ao corte sai, NULL nunca sai —
//     com contagem própria no resultado (deletedVideos /
//     deletedVideoScores).
//
// Quando roda: ao fim de cada rodada de ingestão (runIngest, não-dry-run),
// numa transação, em best-effort — se a retenção falhar, a ingestão NÃO
// falha (o erro é só logado). Também pode rodar manual:
//   npm run retention [-- --days N]
// que usa DATA_RETENTION_DAYS (ou o --days informado) e imprime o resumo.

import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { loadConfig } from '../config.js';
import { getPool, closePool } from '../db.js';
import { withDeadlockRetry } from '../db-retry.js';

export interface RetentionResult {
  cutoff: string;
  retentionDays: number;
  deletedArticles: number;
  deletedScores: number;
  deletedCategories: number;
  deletedClusterLinks: number;
  deletedFavorites: number;
  deletedOrphanClusters: number;
  // Etapa 3.7 — vídeos (mesma regra: published_at NULL nunca sai).
  deletedVideos: number;
  deletedVideoScores: number;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

/** Corte: artigos com published_at anterior a este instante são removidos. */
export function retentionCutoff(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

const OLD_ARTICLES = `IN (
  SELECT id FROM articles
   WHERE published_at IS NOT NULL AND published_at < $1
)`;

/**
 * Remove artigos antigos e dependentes, numa transação. Devolve as
 * contagens por tabela. `pool` é o pg.Pool real; em testes, qualquer
 * objeto com query/connect no mesmo formato serve.
 */
export async function runRetention(
  pool: pg.Pool,
  days: number,
): Promise<RetentionResult> {
  // A transação de deletes pode fechar ciclo de locks com a
  // ingestão inserindo (FKs) em paralelo: deadlock aborta a
  // transação inteira, repetir é idempotente (delete do que já
  // saiu apaga 0). Ver src/db-retry.ts.
  return withDeadlockRetry(() => runRetentionOnce(pool, days));
}

async function runRetentionOnce(
  pool: pg.Pool,
  days: number,
): Promise<RetentionResult> {
  const cutoff = retentionCutoff(days);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const scores = await client.query(
      `DELETE FROM article_scores WHERE article_id ${OLD_ARTICLES}`,
      [cutoff],
    );
    const categories = await client.query(
      `DELETE FROM article_categories WHERE article_id ${OLD_ARTICLES}`,
      [cutoff],
    );
    const clusterLinks = await client.query(
      `DELETE FROM article_clusters WHERE article_id ${OLD_ARTICLES}`,
      [cutoff],
    );
    const favorites = await client.query(
      `DELETE FROM favorites WHERE article_id ${OLD_ARTICLES}`,
      [cutoff],
    );
    const articles = await client.query(
      `DELETE FROM articles WHERE published_at IS NOT NULL AND published_at < $1`,
      [cutoff],
    );
    // Etapa 3.7 — vídeos antigos: scores primeiro (video_scores referencia
    // videos(id) ON DELETE CASCADE, mas a contagem explícita é auditoria),
    // depois os vídeos. published_at NULL nunca é removido, como artigos.
    const videoScores = await client.query(
      `DELETE FROM video_scores WHERE video_id IN (
         SELECT id FROM videos
          WHERE published_at IS NOT NULL AND published_at < $1
       )`,
      [cutoff],
    );
    const videos = await client.query(
      `DELETE FROM videos WHERE published_at IS NOT NULL AND published_at < $1`,
      [cutoff],
    );
    // Clusters órfãos: sem nenhum artigo vinculado restante.
    const orphanClusters = await client.query(
      `DELETE FROM clusters
        WHERE id NOT IN (SELECT cluster_id FROM article_clusters)`,
    );
    await client.query('COMMIT');
    return {
      cutoff: cutoff.toISOString(),
      retentionDays: days,
      deletedArticles: articles.rowCount ?? 0,
      deletedScores: scores.rowCount ?? 0,
      deletedCategories: categories.rowCount ?? 0,
      deletedClusterLinks: clusterLinks.rowCount ?? 0,
      deletedFavorites: favorites.rowCount ?? 0,
      deletedOrphanClusters: orphanClusters.rowCount ?? 0,
      deletedVideos: videos.rowCount ?? 0,
      deletedVideoScores: videoScores.rowCount ?? 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const config = loadConfig();
  const daysArg = process.argv.find((a) => a.startsWith('--days='));
  const days = daysArg ? Number.parseInt(daysArg.slice('--days='.length), 10) : config.dataRetentionDays;
  const pool = getPool(config.databaseUrl);
  runRetention(pool, Number.isFinite(days) && days > 0 ? days : config.dataRetentionDays)
    .then((result) => {
      log({ level: 'info', msg: 'retention_done', ...result });
      return closePool();
    })
    .then(() => process.exit(0))
    .catch(async (err) => {
      log({ level: 'error', msg: 'retention_fatal', err: String(err) });
      await closePool();
      process.exit(1);
    });
}
