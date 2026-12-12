// ingest-async.test.ts — PR (A): POST /ingest assíncrono (202 imediato)
// com trava contra execução dupla (lease na tabela ingest_lock +
// reserva em memória).
//
// A ingestão mockada dorme 400 ms por padrão. O teste do 202 imediato
// NÃO mede milissegundos de parede (asserção frágil sob carga: a
// auditoria da PR #58 viu 459 ms contra um teto de 300 ms numa VM
// saturada, com a rota assíncrona correta): ele prende a ingestão
// num gate que só o teste libera e exige que a resposta volte com a
// ingestão ainda presa. Se o endpoint voltar a ser síncrono, a
// resposta nunca volta enquanto o gate estiver fechado e o teste
// falha — determinístico, sem depender do relógio. Duas chamadas
// simultâneas devem resultar em UMA execução (202 + 409).

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const { fakePool, mockRunIngest, mockClassify, mockCtl } = vi.hoisted(() => {
  const fakePool = {
    query: async (sql: string) => {
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      // Lease da ingestão (migration 004): o UPDATE atômico devolve a
      // linha (rowCount 1 = lease adquirido); liberar é outro UPDATE.
      if (sql.includes('UPDATE ingest_lock')) return { rows: [{ id: 1 }], rowCount: 1 };
      if (sql.includes('FROM ingest_lock')) return { rows: [] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  // mockCtl.delayMs permite ao teste do aviso de meio-lease simular uma
  // rodada lenta sem mudar o comportamento dos demais testes (400 ms).
  // mockCtl.gate, quando presente, prende a ingestão até o teste
  // liberar (prova determinística do 202 assíncrono, sem relógio);
  // mockCtl.finished marca que a ingestão mockada terminou.
  const mockCtl = {
    delayMs: 400,
    gate: null as Promise<void> | null,
    finished: false,
  };
  const mockRunIngest = vi.fn(async () => {
    mockCtl.finished = false;
    if (mockCtl.gate) await mockCtl.gate;
    else await new Promise((r) => setTimeout(r, mockCtl.delayMs));
    mockCtl.finished = true;
    return [
      {
        source: 'vasco-noticias',
        type: 'rss',
        fetched: 5,
        inserted: 2,
        duplicatesUrl: 2,
        duplicatesTitle: 1,
        clustered: 2,
        skipped: false,
        durationMs: 400,
      },
    ];
  });
  const mockClassify = vi.fn(async () => ({
    classified: 2,
    ambiguous: 1,
    llmCalls: 0,
    llmFallbacks: 1,
    skipped: 0,
    spentUsd: 0,
    needsReview: 1,
  }));
  return { fakePool, mockRunIngest, mockClassify, mockCtl };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

vi.mock('../src/ingest/run.js', () => ({
  runIngest: mockRunIngest,
}));

vi.mock('../src/intelligence/run.js', () => ({
  classifyUnscored: mockClassify,
}));

process.env.INGEST_TOKEN = 'token-teste-async';

import app from '../src/server.js';

const HEADERS = { 'x-ingest-token': 'token-teste-async' };

async function waitForRun(runId: string): Promise<Record<string, any>> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    const body = res.json();
    if (body.last_run?.run_id === runId) return body.last_run;
    if (Date.now() > deadline) throw new Error(`rodada ${runId} nao terminou`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('POST /ingest assíncrono + trava (PR A)', () => {
  beforeAll(async () => {
    await app.ready();
  });

  afterEach(() => {
    mockRunIngest.mockClear();
    mockClassify.mockClear();
  });

  it('202 imediato: responde sem esperar a ingestão terminar', async () => {
    // Gate fechado: a ingestão mockada fica presa até o teste liberar.
    // A resposta tem que voltar com ela ainda presa — se a rota voltar
    // a bloquear esperando a ingestão, o inject nunca resolve e o
    // race abaixo falha (o teto de 15 s é só para declarar a falha,
    // não uma asserção de latência: sob carga a resposta assíncrona
    // pode demorar, mas volta; a síncrona, nunca).
    let releaseGate!: () => void;
    mockCtl.gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let res;
    try {
      res = await Promise.race([
        app.inject({ method: 'POST', url: '/ingest', headers: HEADERS }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('POST /ingest nao respondeu com a ingestao presa: rota sincrona?')),
            15_000,
          ),
        ),
      ]);
      expect(res.statusCode).toBe(202);
      expect(mockRunIngest).toHaveBeenCalledTimes(1);
      // A prova: respondeu com a ingestão ainda em curso (gate fechado).
      expect(mockCtl.finished).toBe(false);
    } finally {
      releaseGate();
      mockCtl.gate = null;
    }
    const runId = res.json().run_id as string;
    const last = await waitForRun(runId);
    expect(last.status).toBe('done');
    expect(last.ingest.summary.inserted).toBe(2);
    expect(mockClassify).toHaveBeenCalledTimes(1);
    expect(last.classification.classified).toBe(2);
    expect(last.classification.ambiguous).toBe(1);
    expect(last.classification.needsReview).toBe(1);
  });

  it('duas chamadas simultâneas: 1 execução (202 + 409)', async () => {
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/ingest', headers: HEADERS }),
      app.inject({ method: 'POST', url: '/ingest', headers: HEADERS }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([202, 409]);
    const accepted = a.statusCode === 202 ? a : b;
    const rejected = a.statusCode === 409 ? a : b;
    expect(mockRunIngest).toHaveBeenCalledTimes(1);
    expect(rejected.json().error).toMatch(/em andamento/i);
    expect(rejected.json().run_id).toBe(accepted.json().run_id);
    const last = await waitForRun(accepted.json().run_id as string);
    expect(last.status).toBe('done');
    expect(mockClassify).toHaveBeenCalledTimes(1);
  });

  it('lease detido noutra instância → 409 com o run_id do dono, sem iniciar rodada', async () => {
    // Simula outra instância com o lease: o UPDATE atômico afeta 0
    // linhas e o SELECT do dono devolve o run_id dela. O 409 carrega
    // esse run_id — o lease é dado confirmado, visível entre instâncias.
    const holderRunId = '11111111-2222-3333-4444-555555555555';
    const originalQuery = fakePool.query;
    fakePool.query = async (sql: string) => {
      if (sql.includes('UPDATE ingest_lock') && sql.includes('locked_until < now()')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM ingest_lock')) {
        return {
          rows: [
            {
              run_id: holderRunId,
              started_at: '2026-12-08T20:00:00.000Z',
              locked_until: '2026-12-08T20:10:00.000Z',
            },
          ],
        };
      }
      return originalQuery(sql);
    };
    try {
      const res = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/em andamento/i);
      expect(res.json().run_id).toBe(holderRunId);
      expect(mockRunIngest).not.toHaveBeenCalled();
    } finally {
      fakePool.query = originalQuery;
    }
    // A tentativa frustrada não deixou reserva presa: o próximo POST é aceito.
    const after = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(after.statusCode).toBe(202);
    await waitForRun(after.json().run_id as string);
  });

  it('erro na rodada libera a trava: próximo POST é aceito', async () => {
    mockRunIngest.mockRejectedValueOnce(new Error('falha simulada na coleta'));
    const first = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(first.statusCode).toBe(202);
    const last = await waitForRun(first.json().run_id as string);
    expect(last.status).toBe('error');
    expect(last.error).toMatch(/falha simulada/);
    const second = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(second.statusCode).toBe(202);
    expect(second.json().run_id).not.toBe(first.json().run_id);
    await waitForRun(second.json().run_id as string);
    expect(mockRunIngest).toHaveBeenCalledTimes(2);
  });

  it('enquanto roda, GET /ingestion/status mostra current_run', async () => {
    const res = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(res.statusCode).toBe(202);
    const runId = res.json().run_id as string;
    const status = await app.inject({ method: 'GET', url: '/ingestion/status' });
    const body = status.json();
    // A rodada leva 400 ms; o status lido logo após o 202 ainda a vê
    // em curso (ou já terminada, se o relógio correr — aceita os dois,
    // mas current_run e last_run nunca podem divergir do run_id).
    if (body.current_run) {
      expect(body.current_run.run_id).toBe(runId);
      expect(body.current_run.status).toBe('running');
    } else {
      expect(body.last_run.run_id).toBe(runId);
    }
    const last = await waitForRun(runId);
    expect(last.status).toBe('done');
    const after = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(after.json().current_run).toBeNull();
  });

  it('depois da rodada, novo POST é aceito (trava solta)', async () => {
    const first = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(first.statusCode).toBe(202);
    await waitForRun(first.json().run_id as string);
    const second = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
    expect(second.statusCode).toBe(202);
    expect(second.json().run_id).not.toBe(first.json().run_id);
    await waitForRun(second.json().run_id as string);
    expect(mockRunIngest).toHaveBeenCalledTimes(2);
  });

  it('avisa no log quando a rodada passa da metade do lease', async () => {
    // Lease de 1s -> metade = 500 ms; rodada mockada de 900 ms passa
    // da metade e o aviso ingest_run_exceeds_half_lease deve aparecer.
    // Nos demais testes o lease é o padrão (600s) e o aviso não dispara.
    const prevLease = process.env.INGEST_LOCK_LEASE_SECONDS;
    const prevDelay = mockCtl.delayMs;
    process.env.INGEST_LOCK_LEASE_SECONDS = '1';
    mockCtl.delayMs = 900;
    const warnSpy = vi.spyOn(app.log, 'warn');
    try {
      const res = await app.inject({ method: 'POST', url: '/ingest', headers: HEADERS });
      expect(res.statusCode).toBe(202);
      await waitForRun(res.json().run_id as string);
      const warns = warnSpy.mock.calls.map((c) => c[0] as Record<string, unknown>);
      expect(warns.some((w) => w.msg === 'ingest_run_exceeds_half_lease')).toBe(true);
      const warned = warns.find((w) => w.msg === 'ingest_run_exceeds_half_lease')!;
      expect(warned.lease_seconds).toBe(1);
      expect(warned.half_lease_ms).toBe(500);
    } finally {
      warnSpy.mockRestore();
      mockCtl.delayMs = prevDelay;
      if (prevLease === undefined) delete process.env.INGEST_LOCK_LEASE_SECONDS;
      else process.env.INGEST_LOCK_LEASE_SECONDS = prevLease;
    }
  });
});
