import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

// Etapa 3.5 — POST /ingest com token (INGEST_TOKEN).
// O token é lido de process.env.INGEST_TOKEN a cada requisição, então os
// testes podem trocar o env entre casos sem reimportar o servidor.

const { fakePool, mockRunIngest } = vi.hoisted(() => {
  const fakePool = {
    query: async (sql: string) => {
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      // Lease da ingestão (migration 004): o UPDATE atômico devolve a
      // linha (rowCount 1 = lease adquirido).
      if (sql.includes('UPDATE ingest_lock')) return { rows: [{ id: 1 }], rowCount: 1 };
      if (sql.includes('FROM ingest_lock')) return { rows: [] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  const mockRunIngest = vi.fn(async () => [
    {
      source: 'vasco-noticias',
      type: 'rss',
      fetched: 5,
      inserted: 2,
      duplicatesUrl: 2,
      duplicatesTitle: 1,
      clustered: 1,
      skipped: false,
      durationMs: 12,
    },
    {
      source: 'canal-yt',
      type: 'youtube',
      fetched: 0,
      inserted: 0,
      duplicatesUrl: 0,
      duplicatesTitle: 0,
      clustered: 0,
      skipped: true,
      skipReason: 'skipped, sem chave (YOUTUBE_API_KEY ausente)',
      durationMs: 1,
    },
  ]);
  return { fakePool, mockRunIngest };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

vi.mock('../src/ingest/run.js', () => ({
  runIngest: mockRunIngest,
}));

process.env.INGEST_TOKEN = 'token-teste-3-5';

import app from '../src/server.js';

// A rodada roda em segundo plano depois do 202: espera o servidor ficar
// ocioso (current_run null) antes do próximo teste, senão o próximo POST
// válido levaria 409 da rodada anterior.
async function waitForIdle(): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    if (res.json().current_run === null) return;
    if (Date.now() > deadline) throw new Error('ingestao em segundo plano nao terminou');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('POST /ingest com token (Etapa 3.5)', () => {
  beforeAll(async () => {
    await app.ready();
  });

  afterEach(async () => {
    await waitForIdle();
    process.env.INGEST_TOKEN = 'token-teste-3-5';
    mockRunIngest.mockClear();
  });

  it('sem token → 401 e NÃO roda a ingestão', async () => {
    const res = await app.inject({ method: 'POST', url: '/ingest' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/token/i);
    expect(mockRunIngest).not.toHaveBeenCalled();
  });

  it('token errado → 401 e NÃO roda a ingestão', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/ingest',
      headers: { authorization: 'Bearer token-errado' },
    });
    expect(res.statusCode).toBe(401);
    expect(mockRunIngest).not.toHaveBeenCalled();
  });

  // PR (A): 202 imediato, sem resumo — a rodada roda em segundo plano e
  // o resumo fica em GET /ingestion/status (last_run).
  it('token certo via Authorization: Bearer → 202 aceito, com run_id', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/ingest',
      headers: { authorization: 'Bearer token-teste-3-5' },
    });
    expect(res.statusCode).toBe(202);
    expect(mockRunIngest).toHaveBeenCalledWith({ dryRun: false });
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.status).toBe('accepted');
    expect(typeof body.run_id).toBe('string');
    expect(body.run_id.length).toBeGreaterThan(0);
    expect(typeof body.started_at).toBe('string');
  });

  it('token certo via X-Ingest-Token → 202', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/ingest',
      headers: { 'x-ingest-token': 'token-teste-3-5' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().ok).toBe(true);
    expect(res.json().status).toBe('accepted');
  });

  it('alias POST /api/ingest aceita o mesmo token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/ingest',
      headers: { 'x-ingest-token': 'token-teste-3-5' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().run_id).toBeDefined();
  });

  it('resumo da rodada aparece em GET /ingestion/status (last_run)', async () => {
    const post = await app.inject({
      method: 'POST',
      url: '/ingest',
      headers: { 'x-ingest-token': 'token-teste-3-5' },
    });
    const runId = post.json().run_id as string;
    await waitForIdle();
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.last_run.run_id).toBe(runId);
    expect(body.last_run.status).toBe('done');
    expect(body.last_run.ingest.summary.fetched).toBe(5);
    expect(body.last_run.ingest.summary.inserted).toBe(2);
    expect(body.last_run.ingest.summary.duplicates).toBe(3);
    expect(body.last_run.ingest.summary.errors).toBe(0);
    expect(body.last_run.ingest.summary.skipped).toBe(1);
    expect(body.last_run.ingest.summary.skippedTooOld).toBe(0);
    expect(body.last_run.ingest.sources).toHaveLength(2);
    expect(body.current_run).toBeNull();
  });

  it('sem INGEST_TOKEN configurado → 503 (nunca aceita sem token)', async () => {
    delete process.env.INGEST_TOKEN;
    const res = await app.inject({
      method: 'POST',
      url: '/ingest',
      headers: { authorization: 'Bearer qualquer-coisa' },
    });
    expect(res.statusCode).toBe(503);
    expect(mockRunIngest).not.toHaveBeenCalled();
  });

  it('CORS: preflight de POST /ingest permite Authorization e X-Ingest-Token', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/ingest',
      headers: {
        origin: 'https://cron.exemplo.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, x-ingest-token',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers['access-control-allow-headers']).toContain('Authorization');
    expect(res.headers['access-control-allow-headers']).toContain('X-Ingest-Token');
  });
});
