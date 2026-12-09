// backfill-status.test.ts — PR (E): progresso do backfill em
// GET /ingestion/status e /health respondendo enquanto o backfill roda.
//
// Pool mockado + classificação lenta (400 ms) simulada — sem banco real
// e sem rede externa. O backfill roda em segundo plano (não await na
// rota): o teste lê o status DURANTE a execução e afirma que o servidor
// continua respondendo /health.

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const { fakePool, mockClassify, mockClusters, lockCtl } = vi.hoisted(() => {
  const lockCtl = { held: false, holderRunId: 'outra-instancia-1111' };
  const fakePool = {
    query: async (sql: string) => {
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      // Lease da ingestão (migration 004): o UPDATE atômico devolve a
      // linha (rowCount 1 = lease adquirido); com lockCtl.held, outra
      // instância o detém (rowCount 0 + SELECT do dono).
      if (sql.includes('UPDATE ingest_lock')) {
        return lockCtl.held ? { rows: [], rowCount: 0 } : { rows: [{ id: 1 }], rowCount: 1 };
      }
      if (sql.includes('FROM ingest_lock')) {
        return lockCtl.held
          ? {
              rows: [
                {
                  run_id: lockCtl.holderRunId,
                  started_at: '2026-12-08T20:00:00.000Z',
                  locked_until: '2026-12-08T20:10:00.000Z',
                },
              ],
            }
          : { rows: [] };
      }
      return { rows: [] };
    },
    on: () => undefined,
  };
  // Classificação lenta (400 ms) que reporta progresso no meio: o
  // status do backfill tem que mostrar o progresso ENQUANTO roda.
  const mockClassify = vi.fn(
    async (_pool: unknown, opts?: { onProgress?: (p: Record<string, number>) => void }) => {
      opts?.onProgress?.({ total: 10, processed: 5, classified: 5, skipped: 0 });
      await new Promise((r) => setTimeout(r, 400));
      return {
        total: 10,
        classified: 5,
        ambiguous: 1,
        llmCalls: 0,
        llmFallbacks: 1,
        skipped: 5,
        spentUsd: 0,
        needsReview: 1,
      };
    },
  );
  const mockClusters = vi.fn(async () => ({ examined: 5, created: 5 }));
  return { fakePool, mockClassify, mockClusters, lockCtl };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

vi.mock('../src/intelligence/run.js', () => ({
  classifyUnscored: mockClassify,
}));

vi.mock('../src/ingest/backfill-clusters.js', () => ({
  backfillSingletonClusters: mockClusters,
}));

import app from '../src/server.js';
import { runBackfills } from '../src/backfill.js';

describe('backfill em GET /ingestion/status (pool mockado)', () => {
  beforeAll(async () => {
    await app.ready();
  });

  afterEach(() => {
    mockClassify.mockClear();
    mockClusters.mockClear();
    lockCtl.held = false;
  });

  it('antes de qualquer rodada, backfill está idle', async () => {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.statusCode).toBe(200);
    const backfill = res.json().backfill;
    expect(backfill.status).toBe('idle');
    expect(backfill.started_at).toBeNull();
    expect(backfill.finished_at).toBeNull();
    expect(backfill.classify).toBeNull();
    expect(backfill.clusters).toBeNull();
    expect(backfill.error).toBeNull();
  });

  it('enquanto roda, o status mostra running com progresso e /health responde 200', async () => {
    const running = runBackfills(fakePool as never);
    // A classificação mockada leva 400 ms: com 100 ms o backfill ainda
    // está em curso e o progresso já foi reportado pelo onProgress.
    await new Promise((r) => setTimeout(r, 100));
    const status = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(status.statusCode).toBe(200);
    const backfill = status.json().backfill;
    expect(backfill.status).toBe('running');
    expect(backfill.started_at).not.toBeNull();
    expect(backfill.classify.total).toBe(10);
    expect(backfill.classify.processed).toBe(5);
    expect(backfill.classify.classified).toBe(5);

    // O servidor responde /health ENQUANTO o backfill roda em segundo
    // plano — é o ponto da PR (E): a porta abre antes do backfill.
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe('ok');

    const done = await running;
    expect(done.status).toBe('done');
    const after = await app.inject({ method: 'GET', url: '/ingestion/status' });
    const final = after.json().backfill;
    expect(final.status).toBe('done');
    expect(final.finished_at).not.toBeNull();
    expect(final.error).toBeNull();
    expect(final.classify).toEqual({
      total: 10,
      processed: 10,
      classified: 5,
      skipped: 5,
      ambiguous: 1,
      llmCalls: 0,
      llmFallbacks: 1,
      spentUsd: 0,
      needsReview: 1,
    });
    expect(final.clusters).toEqual({ examined: 5, created: 5 });
    // Os campos atuais do status continuam intactos.
    expect(after.json()).toHaveProperty('summary');
    expect(after.json()).toHaveProperty('review');
    expect(after.json()).toHaveProperty('current_run');
    expect(after.json()).toHaveProperty('last_run');
    expect(mockClassify).toHaveBeenCalledTimes(1);
    expect(mockClusters).toHaveBeenCalledTimes(1);
  });

  it('lease detido por outro dono: skipped, sem classificar nem clusterizar', async () => {
    lockCtl.held = true;
    const status = await runBackfills(fakePool as never);
    expect(status.status).toBe('skipped');
    expect(status.classify).toBeNull();
    expect(status.clusters).toBeNull();
    expect(status.finished_at).not.toBeNull();
    expect(mockClassify).not.toHaveBeenCalled();
    expect(mockClusters).not.toHaveBeenCalled();
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.json().backfill.status).toBe('skipped');
  });
});
