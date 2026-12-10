// feed-cache.test.ts — cache do GET /feed, /sources e /categories
// (P0-B1/B5). Mesmo padrão de pool mockado de test/feed.test.ts: o
// mock casa por substring e devolve linhas fixas; NÃO valida o SQL.
// O que é validado aqui: MISS na 1ª chamada, HIT na 2ª com os mesmos
// parâmetros, isolamento entre parâmetros diferentes, expiração do
// TTL de 60 s e compartilhamento do cache entre os aliases /api e sem
// /api (mesma chave, mesmo conteúdo).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { clusterRow, memberRow, memberRow2, calls, fakePool } = vi.hoisted(() => {
  const clusterRow = {
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    title: 'Vasco anuncia a compra de Robert Renan',
    summary: 'Vasco anuncia a compra de Robert Renan.',
    latest_published_at: '2026-12-07T15:00:00.000Z',
    max_relevance: 95,
    rep_article_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    rep_category: 'mercado-da-bola',
  };
  const base = {
    excerpt: 'O Vasco anunciou a compra.',
    image_url: null,
    published_at: '2026-12-07T15:00:00.000Z',
    url: 'https://vasconoticias.com.br/robert-renan/',
    source_slug: 'vasco-noticias',
    source_name: 'Vasco Notícias',
    category_slug: 'mercado-da-bola',
    category_name: 'Mercado da Bola',
    // P0-B2: a query em lote devolve o cluster de cada membro; o
    // agrupamento em memória depende desta coluna.
    member_cluster_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  };
  const memberRow = {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    title: 'Vasco anuncia a compra de Robert Renan com contrato até 2030',
    relevance_score: 95,
    ...base,
  };
  const memberRow2 = {
    ...base,
    id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    title: 'Robert Renan comemora permanência no Vasco',
    published_at: '2026-12-07T18:00:00.000Z',
    url: 'https://torcedores.com/robert-renan/',
    source_slug: 'torcedores',
    source_name: 'Torcedores.com',
    relevance_score: 90,
  };
  // Contagem de consultas por tipo, para provar que o HIT não toca o
  // banco (a contagem não cresce na 2ª chamada com os mesmos params).
  const calls = { feedList: 0, feedMembers: 0, sources: 0, categories: 0 };
  const fakePool = {
    query: async (sql: string, params?: unknown[]) => {
      // O NOT EXISTS (SELECT 1 FROM content_takedowns ...) da retirada
      // (migration 007) está no WHERE das consultas de feed/artigos. O
      // 'SELECT 1' do /health é só ele; se o branch 'SELECT 1' viesse
      // antes, as consultas casariam nele (mesmo caso de
      // test/server.test.ts) — por isso ele fica por último.
      if (sql.includes('FROM clusters c')) {
        calls.feedList += 1;
        if (params?.[0] === 'cluster-desconhecido') return { rows: [] };
        return { rows: [clusterRow] };
      }
      if (sql.includes('article_clusters')) {
        calls.feedMembers += 1;
        return { rows: [memberRow, memberRow2] };
      }
      if (sql.includes('FROM sources')) {
        calls.sources += 1;
        return {
          rows: [
            {
              slug: 'vasco-noticias',
              name: 'Vasco Notícias',
              type: 'rss',
              site_url: 'https://vasconoticias.com.br/',
              active: true,
            },
          ],
        };
      }
      if (sql.includes('FROM categories')) {
        calls.categories += 1;
        return { rows: [{ slug: 'jogo', name: 'Jogo' }] };
      }
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  return { clusterRow, memberRow, memberRow2, calls, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app, { CACHE_TTL_SECONDS } from '../src/server.js';

describe('TTL configurado', () => {
  it('é 60 segundos (padrão de /articles e /videos)', () => {
    expect(CACHE_TTL_SECONDS).toBe(60);
  });
});

describe('GET /feed com cache', () => {
  beforeEach(() => {
    calls.feedList = 0;
    calls.feedMembers = 0;
  });

  it('1ª chamada é MISS e a 2ª idêntica é HIT, sem tocar o banco', async () => {
    const first = await app.inject({ method: 'GET', url: '/feed?limit=5' });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(calls.feedList).toBe(1);
    expect(calls.feedMembers).toBe(1);

    const second = await app.inject({ method: 'GET', url: '/feed?limit=5' });
    expect(second.statusCode).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.json()).toEqual(first.json());
    expect(calls.feedList).toBe(1);
    expect(calls.feedMembers).toBe(1);
  });

  it('alias /api/feed compartilha o cache com /feed', async () => {
    const first = await app.inject({ method: 'GET', url: '/feed?limit=6' });
    expect(first.headers['x-cache']).toBe('MISS');
    const second = await app.inject({ method: 'GET', url: '/api/feed?limit=6' });
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.json()).toEqual(first.json());
    expect(calls.feedList).toBe(1);
  });

  it('parâmetros diferentes têm chaves diferentes (isolamento)', async () => {
    const a = await app.inject({ method: 'GET', url: '/feed?limit=7' });
    expect(a.headers['x-cache']).toBe('MISS');
    const b = await app.inject({ method: 'GET', url: '/feed?limit=8' });
    expect(b.headers['x-cache']).toBe('MISS');
    const c = await app.inject({ method: 'GET', url: '/feed?limit=7&category=jogo' });
    expect(c.headers['x-cache']).toBe('MISS');
    const d = await app.inject({ method: 'GET', url: '/feed?limit=7' });
    expect(d.headers['x-cache']).toBe('HIT');
    expect(calls.feedList).toBe(3);
  });

  it('após o TTL expirar, a próxima chamada é MISS de novo', async () => {
    vi.useFakeTimers();
    try {
      const first = await app.inject({ method: 'GET', url: '/feed?limit=9' });
      expect(first.headers['x-cache']).toBe('MISS');
      const hit = await app.inject({ method: 'GET', url: '/feed?limit=9' });
      expect(hit.headers['x-cache']).toBe('HIT');
      // Dentro do TTL (30 s): continua HIT.
      await vi.advanceTimersByTimeAsync(30_000);
      const inside = await app.inject({ method: 'GET', url: '/feed?limit=9' });
      expect(inside.headers['x-cache']).toBe('HIT');
      // Depois do TTL (61 s): expirou, MISS de novo e o banco é
      // consultado outra vez.
      await vi.advanceTimersByTimeAsync(31_000);
      const expired = await app.inject({ method: 'GET', url: '/feed?limit=9' });
      expect(expired.headers['x-cache']).toBe('MISS');
      expect(expired.json()).toEqual(first.json());
    } finally {
      vi.useRealTimers();
    }
  });

  it('resposta em cache preserva o contrato (clusters + next_cursor)', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed?limit=5' });
    const body = res.json() as { clusters: Array<{ id: string }>; next_cursor: unknown };
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0].id).toBe(clusterRow.id);
    expect(body).toHaveProperty('next_cursor');
  });
});

describe('GET /sources e /categories com cache', () => {
  it('/sources: MISS, HIT, e alias /api/sources compartilha o cache', async () => {
    const first = await app.inject({ method: 'GET', url: '/sources' });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(calls.sources).toBe(1);
    const second = await app.inject({ method: 'GET', url: '/api/sources' });
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.json()).toEqual(first.json());
    expect(calls.sources).toBe(1);
  });

  it('/categories: MISS, HIT, e alias /api/categories compartilha o cache', async () => {
    const first = await app.inject({ method: 'GET', url: '/categories' });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    expect(calls.categories).toBe(1);
    const second = await app.inject({ method: 'GET', url: '/api/categories' });
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.json()).toEqual(first.json());
    expect(calls.categories).toBe(1);
  });

  it('/sources e /categories não compartilham a chave entre si', async () => {
    const s = await app.inject({ method: 'GET', url: '/sources' });
    const c = await app.inject({ method: 'GET', url: '/categories' });
    expect(s.json()).not.toEqual(c.json());
  });
});
