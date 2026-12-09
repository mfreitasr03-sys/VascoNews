// backfill.ts — backfills pós-listen (PR E).
//
// ANTES (PR #6): o start era sequencial — `node dist/migrate.js &&
// node dist/seed.js && node dist/server.js` — e o migrate.ts rodava os
// backfills (classificação + clusters singleton) ANTES do listen. A
// classificação de 284 artigos levou ~5 min no deploy porque o
// classifyAll fazia ~850 round-trips sequenciais ao banco; a porta só
// abriu ~5,5 min depois do início e o Render registrou "Port scan
// timeout" (o deploy ainda foi live, mas o cold start ficou longo).
//
// AGORA: o servidor escuta a porta PRIMEIRO e os backfills rodam DEPOIS
// do listen, em segundo plano (`void runBackfills(pool)` em
// src/server.ts, função startServer). Falha de migration continua
// derrubando o deploy (migrations seguem síncronas antes do listen);
// só os backfills mudaram de lugar — e, se falharem, só logam o erro
// (status 'error' em GET /ingestion/status), sem derrubar o servidor.
// A próxima rodada de ingestão cobre os artigos sem score via
// classifyUnscored (que já existe e é idempotente).
//
// TRAVA: os backfills usam o MESMO lease da ingestão (tabela
// ingest_lock, migration 004 — ver src/ingest/lock.ts). Ao iniciar,
// tentam adquirir o lease; se outra instância (ou uma rodada de
// ingestão) o detém, o backfill é PULADO com log (status 'skipped') e
// NÃO roda em paralelo. O backfill libera o lease ao terminar — só o
// dono libera (WHERE run_id) — e, se falhar no meio, libera no finally.
// Se o processo morrer sem liberar, o lease expira sozinho (padrão
// 600s) e o próximo deploy/rodada assume.
//
// LOTES: a classificação grava em lotes de 50 (upsertScores +
// replaceArticleCategoriesBatch, src/intelligence/store.ts) e os
// clusters singleton são criados em lotes de 100 (createSingletonClusters,
// src/ingest/run.ts); a checagem de scores existentes é UMA consulta
// (getExistingScores). A semântica não muda: só regras por padrão; LLM
// só com ANTHROPIC_API_KEY e dentro de LLM_DAILY_COST_LIMIT_USD
// (padrão US$ 1,00); needs_review 30–49 mantido (trigger); idempotência
// por content_hash mantida.
//
// PROGRESSO: o estado vive em memória, mesmo padrão de current_run /
// last_run do /ingest (zera no restart/deploy — não é persistido).
// GET /ingestion/status expõe `backfill` com o objeto abaixo; durante
// a fase de classificação, `classify` já mostra total/processados —
// os demais campos da fase (ambiguous, llmCalls, ...) ficam em 0 até a
// fase terminar e são preenchidos no objeto final.

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { classifyUnscored } from './intelligence/run.js';
import { backfillSingletonClusters } from './ingest/backfill-clusters.js';
import { loadIntelligenceConfig } from './intelligence/config.js';
import {
  tryAcquireIngestLock,
  releaseIngestLock,
  ingestLockLeaseSeconds,
} from './ingest/lock.js';

export interface BackfillClassifyStats {
  total: number;
  processed: number;
  classified: number;
  skipped: number;
  ambiguous: number;
  llmCalls: number;
  llmFallbacks: number;
  spentUsd: number;
  needsReview: number;
}

export interface BackfillStatus {
  status: 'idle' | 'running' | 'done' | 'skipped' | 'error';
  started_at: string | null;
  finished_at: string | null;
  classify: BackfillClassifyStats | null;
  clusters: { examined: number; created: number } | null;
  error: string | null;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

const IDLE_STATUS: BackfillStatus = {
  status: 'idle',
  started_at: null,
  finished_at: null,
  classify: null,
  clusters: null,
  error: null,
};

let backfillStatus: BackfillStatus = { ...IDLE_STATUS };

/** Foto atual do backfill (cópia — o estado interno não vaza mutável). */
export function getBackfillStatus(): BackfillStatus {
  return {
    ...backfillStatus,
    classify: backfillStatus.classify ? { ...backfillStatus.classify } : null,
    clusters: backfillStatus.clusters ? { ...backfillStatus.clusters } : null,
  };
}

/**
 * Roda os backfills (classificação + clusters singleton) sob o lease da
 * ingestão. Nunca lança: falha vira status 'error' (com a mensagem) e
 * o lease é liberado no finally — o servidor nunca cai por causa dele.
 * Se o lease estiver detido, retorna status 'skipped' sem tocar no banco.
 */
export async function runBackfills(pool: pg.Pool): Promise<BackfillStatus> {
  // run_id é UUID puro (sem prefixo): a coluna ingest_lock.run_id é
  // UUID e `backfill-<uuid>` quebraria o UPDATE com "invalid input
  // syntax for type uuid". O backfill se distingue nos logs pelo
  // `msg` (backfill_*) e no status, não pelo run_id.
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  backfillStatus = {
    ...IDLE_STATUS,
    status: 'running',
    started_at: startedAt,
  };
  const leaseSeconds = ingestLockLeaseSeconds();
  const startedAtMs = Date.now();
  // Mesmo aviso de meio-lease das rodadas de ingestão: se o backfill
  // passar da metade do lease, outra rodada pode assumir quando ele
  // expirar — o aviso no log deixa o caso visível antes disso.
  const halfLeaseTimer = setTimeout(() => {
    log({
      level: 'warn',
      msg: 'backfill_exceeds_half_lease',
      run_id: runId,
      lease_seconds: leaseSeconds,
      elapsed_ms: Date.now() - startedAtMs,
    });
  }, (leaseSeconds * 1000) / 2);
  halfLeaseTimer.unref?.();
  try {
    let acquired;
    try {
      acquired = await tryAcquireIngestLock(pool, runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      backfillStatus = {
        ...backfillStatus,
        status: 'error',
        finished_at: new Date().toISOString(),
        error: msg,
      };
      log({ level: 'error', msg: 'backfill_lock_error', run_id: runId, error: msg });
      return getBackfillStatus();
    }
    if (!acquired.acquired) {
      backfillStatus = {
        ...backfillStatus,
        status: 'skipped',
        finished_at: new Date().toISOString(),
      };
      log({
        level: 'info',
        msg: 'backfill_skipped_lease_held',
        run_id: runId,
        holder_run_id: acquired.holder?.run_id ?? null,
      });
      return getBackfillStatus();
    }
    try {
      const classifyStats = await classifyUnscored(pool, {
        onProgress: (p) => {
          // Durante a fase, só total/processados/classificados/pulados
          // são vivos; o resto é preenchido no objeto final, abaixo.
          backfillStatus = {
            ...backfillStatus,
            classify: {
              total: p.total,
              processed: p.processed,
              classified: p.classified,
              skipped: p.skipped,
              ambiguous: 0,
              llmCalls: 0,
              llmFallbacks: 0,
              spentUsd: 0,
              needsReview: 0,
            },
          };
        },
      });
      backfillStatus = {
        ...backfillStatus,
        classify: {
          total: classifyStats.total,
          processed: classifyStats.total,
          classified: classifyStats.classified,
          skipped: classifyStats.skipped,
          ambiguous: classifyStats.ambiguous,
          llmCalls: classifyStats.llmCalls,
          llmFallbacks: classifyStats.llmFallbacks,
          spentUsd: classifyStats.spentUsd,
          needsReview: classifyStats.needsReview,
        },
      };
      const cutoff = loadIntelligenceConfig().relevance.feed_cutoff;
      const clusterStats = await backfillSingletonClusters(pool, cutoff);
      backfillStatus = {
        ...backfillStatus,
        clusters: clusterStats,
        status: 'done',
        finished_at: new Date().toISOString(),
      };
      log({
        level: 'info',
        msg: 'backfill_done',
        run_id: runId,
        duration_ms: Date.now() - startedAtMs,
        lease_seconds: leaseSeconds,
        classified: classifyStats.classified,
        skipped: classifyStats.skipped,
        clusters_created: clusterStats.created,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      backfillStatus = {
        ...backfillStatus,
        status: 'error',
        finished_at: new Date().toISOString(),
        error: msg,
      };
      log({ level: 'error', msg: 'backfill_error', run_id: runId, error: msg });
    } finally {
      // Liberação explícita do lease (só se eu ainda for o dono). Se o
      // processo morrer antes daqui, o lease expira sozinho.
      await releaseIngestLock(pool, runId);
    }
    return getBackfillStatus();
  } finally {
    clearTimeout(halfLeaseTimer);
  }
}
