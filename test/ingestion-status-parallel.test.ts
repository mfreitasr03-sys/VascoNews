// ingestion-status-parallel.test.ts — P0-B4: as consultas de
// GET /ingestion/status rodam em paralelo e cada uma é best-effort
// (a falha de uma não derruba as demais). O mock devolve promises
// controladas pelo teste, para provar que as cinco consultas são
// DISPARADAS antes de qualquer uma resolver (no código sequencial
// antigo, só a 1ª teria começado). A 5ª é a contagem de retiradas
// ativas (política editorial, migration 007), incluída no paralelo
// na fusão com a PR #18.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { pending, failFlags, fakePool } = vi.hoisted(() => {
  type Deferred = {
    key: string;
    resolve: (value: { rows: unknown[] }) => void;
  };
  const pending: Deferred[] = [];
  const failFlags = { sources: false, needsReview: false, videosTotal: false, videosVisible: false };
  const fakePool = {
    query: (sql: string) => {
      if (sql.includes('SELECT 1')) {
        return Promise.resolve({ rows: [{ '?column?': 1 }] });
      }
      let key = 'other';
      if (sql.includes('FROM sources')) key = 'sources';
      else if (sql.includes('article_scores WHERE needs_review')) key = 'needsReview';
      else if (sql.includes('COUNT(*)') && sql.includes('FROM videos')) {
        key = sql.includes('video_scores') ? 'videosVisible' : 'videosTotal';
      } else if (sql.includes('FROM content_takedowns')) key = 'takedowns';
      if ((failFlags as Record<string, boolean>)[key]) {
        return Promise.reject(new Error(`falha simulada em ${key}`));
      }
      return new Promise<{ rows: unknown[] }>((resolve) => {
        pending.push({ key, resolve });
      });
    },
    on: () => undefined,
  };
  return { pending, failFlags, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app from '../src/server.js';

const sourceRow = {
  slug: 'vasco-noticias',
  name: 'Vasco Notícias',
  type: 'rss',
  active: true,
  fetch_interval_minutes: 10,
  last_fetched_at: '2026-12-08T13:00:00.000Z',
  last_error: null,
  status: 'ok',
};

function resolveAll() {
  for (const d of [...pending]) {
    if (d.key === 'sources') d.resolve({ rows: [sourceRow] });
    else if (d.key === 'needsReview') d.resolve({ rows: [{ count: '3' }] });
    else if (d.key === 'videosTotal') d.resolve({ rows: [{ count: '5' }] });
    else if (d.key === 'videosVisible') d.resolve({ rows: [{ count: '2' }] });
    else if (d.key === 'takedowns') d.resolve({ rows: [{ n: '2' }] });
    else d.resolve({ rows: [] });
  }
  pending.length = 0;
}

beforeEach(() => {
  pending.length = 0;
  failFlags.sources = false;
  failFlags.needsReview = false;
  failFlags.videosTotal = false;
  failFlags.videosVisible = false;
});

describe('GET /ingestion/status — paralelização (P0-B4)', () => {
  it('dispara as 5 consultas antes de qualquer uma resolver', async () => {
    const promise = app.inject({ method: 'GET', url: '/ingestion/status' });
    // Dá tempo do handler disparar as consultas (microtasks/ticks).
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }
    const started = pending.map((d) => d.key).sort();
    expect(started).toEqual(['needsReview', 'sources', 'takedowns', 'videosTotal', 'videosVisible']);
    resolveAll();
    const res = await promise;
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      sources: unknown[];
      review: { needs_review: number };
      videos: { total: number; visible: number };
      takedowns: { active: number };
    };
    expect(body.sources).toHaveLength(1);
    expect(body.review.needs_review).toBe(3);
    expect(body.videos.total).toBe(5);
    expect(body.videos.visible).toBe(2);
    expect(body.takedowns.active).toBe(2);
  });

  it('falha na contagem needs_review não derruba o endpoint (vira null)', async () => {
    failFlags.needsReview = true;
    const promise = app.inject({ method: 'GET', url: '/ingestion/status' });
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }
    // As demais consultas ficaram pendentes no mock; resolve para o
    // handler terminar (o needs_review já rejeitou sozinho).
    resolveAll();
    const res = await promise;
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      sources: unknown[];
      review: { needs_review: number | null };
      videos: { total: number } | null;
    };
    expect(body.sources).toHaveLength(1);
    expect(body.review.needs_review).toBeNull();
    expect(body.videos?.total).toBe(5);
  });

  it('falha nas contagens de vídeos não derruba o endpoint (videos vira null)', async () => {
    failFlags.videosTotal = true;
    failFlags.videosVisible = true;
    const promise = app.inject({ method: 'GET', url: '/ingestion/status' });
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }
    resolveAll();
    const res = await promise;
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      review: { needs_review: number | null };
      videos: unknown;
    };
    expect(body.review.needs_review).toBe(3);
    expect(body.videos).toBeNull();
  });

  it('falha na consulta de sources continua derrubando o endpoint (como antes)', async () => {
    failFlags.sources = true;
    const promise = app.inject({ method: 'GET', url: '/ingestion/status' });
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }
    resolveAll();
    const res = await promise;
    expect(res.statusCode).toBe(500);
  });
});
