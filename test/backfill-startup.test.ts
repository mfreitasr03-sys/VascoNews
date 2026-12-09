// backfill-startup.test.ts — PR (E): o servidor escuta a porta ANTES
// de disparar os backfills. Teste no nível do código/startup (sem rede
// externa e sem banco real): o listen é espiado e o backfill é mockado;
// o que se afirma é a ORDEM das chamadas em startServer().

import { describe, it, expect, vi } from 'vitest';

const { mockRunBackfills } = vi.hoisted(() => {
  const mockRunBackfills = vi.fn(async () => ({
    status: 'done',
    started_at: null,
    finished_at: null,
    classify: null,
    clusters: null,
    error: null,
  }));
  return { mockRunBackfills };
});

vi.mock('../src/db.js', () => ({
  getPool: () => ({ query: async () => ({ rows: [] }), on: () => undefined }),
  closePool: async () => undefined,
}));

vi.mock('../src/backfill.js', () => ({
  runBackfills: mockRunBackfills,
  getBackfillStatus: () => ({
    status: 'idle',
    started_at: null,
    finished_at: null,
    classify: null,
    clusters: null,
    error: null,
  }),
}));

import app, { startServer } from '../src/server.js';

describe('startServer: listen antes do backfill (PR E)', () => {
  it('escuta a porta primeiro e só depois dispara o backfill', async () => {
    const order: string[] = [];
    const listenSpy = vi.spyOn(app, 'listen').mockImplementation(async () => {
      order.push('listen');
      return '';
    });
    mockRunBackfills.mockImplementation(async () => {
      order.push('backfill');
      return {
        status: 'done',
        started_at: null,
        finished_at: null,
        classify: null,
        clusters: null,
        error: null,
      };
    });
    try {
      await startServer();
      expect(order).toEqual(['listen', 'backfill']);
      expect(mockRunBackfills).toHaveBeenCalledTimes(1);
      // O backfill é disparado sem await (segundo plano): startServer
      // não espera ele terminar para devolver o controle.
      expect(listenSpy).toHaveBeenCalledTimes(1);
    } finally {
      listenSpy.mockRestore();
    }
  });
});
