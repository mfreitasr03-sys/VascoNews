// feed-batch.test.ts — P0-B2: os membros da página inteira vêm numa
// única query (antes: 1 query por cluster, em await sequencial).
// Mesmo padrão de pool mockado de test/feed.test.ts: o mock casa por
// substring e devolve linhas fixas; NÃO valida o SQL (a validade do
// SQL foi verificada contra o Postgres real — ver a prova
// antes/depois no relatório da PR). O que é validado aqui: com 2
// clusters na página, a rota faz 1 query de lista + 1 query de
// membros, e cada card recebe só os seus membros, na ordem certa.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { clusterRowA, clusterRowB, memberA1, memberA2, memberB1, calls, fakePool } = vi.hoisted(() => {
  const clusterRowA = {
    id: 'aaaaaaaa-0000-0000-0000-00000000000a',
    title: 'Vasco anuncia a compra de Robert Renan',
    summary: 'Vasco anuncia a compra de Robert Renan.',
    latest_published_at: '2026-12-07T15:00:00.000Z',
    max_relevance: 95,
    rep_article_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    rep_category: 'mercado-da-bola',
  };
  const clusterRowB = {
    id: 'bbbbbbbb-0000-0000-0000-00000000000b',
    title: 'Vasco vence o clássico e assume a liderança',
    summary: 'Vasco vence o clássico e assume a liderança.',
    latest_published_at: '2026-12-07T12:00:00.000Z',
    max_relevance: 80,
    rep_article_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    rep_category: 'jogo',
  };
  const base = {
    excerpt: 'Trecho de teste.',
    image_url: null,
    published_at: '2026-12-07T15:00:00.000Z',
    url: 'https://vasconoticias.com.br/teste/',
    source_slug: 'vasco-noticias',
    source_name: 'Vasco Notícias',
    category_slug: 'mercado-da-bola',
    category_name: 'Mercado da Bola',
  };
  const memberA1 = {
    ...base,
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    title: 'Vasco anuncia a compra de Robert Renan com contrato até 2030',
    relevance_score: 95,
    member_cluster_id: clusterRowA.id,
  };
  const memberA2 = {
    ...base,
    id: 'aaaaaaaa-0000-0000-0000-0000000000a2',
    title: 'Robert Renan comemora permanência no Vasco',
    published_at: '2026-12-07T18:00:00.000Z',
    url: 'https://torcedores.com/robert-renan/',
    source_slug: 'torcedores',
    source_name: 'Torcedores.com',
    relevance_score: 90,
    member_cluster_id: clusterRowA.id,
  };
  const memberB1 = {
    ...base,
    id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    title: 'Vasco vence o clássico por 2 a 0',
    published_at: '2026-12-07T12:00:00.000Z',
    url: 'https://vasconoticias.com.br/classico/',
    source_slug: 'vasco-noticias',
    source_name: 'Vasco Notícias',
    category_slug: 'jogo',
    category_name: 'Jogo',
    relevance_score: 80,
    member_cluster_id: clusterRowB.id,
  };
  const calls = { feedList: 0, feedMembers: 0 };
  const fakePool = {
    query: async (sql: string) => {
      // A query de lista contém 'FROM clusters c' (CTE page) e a de
      // membros contém 'article_clusters' — a ordem importa, como
      // nos outros mocks de feed.
      if (sql.includes('FROM clusters c')) {
        calls.feedList += 1;
        return { rows: [clusterRowA, clusterRowB] };
      }
      if (sql.includes('article_clusters')) {
        calls.feedMembers += 1;
        return { rows: [memberA1, memberA2, memberB1] };
      }
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  return { clusterRowA, clusterRowB, memberA1, memberA2, memberB1, calls, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app from '../src/server.js';

describe('GET /feed com membros em lote (P0-B2)', () => {
  beforeEach(() => {
    calls.feedList = 0;
    calls.feedMembers = 0;
  });

  it('2 clusters na página: 1 query de lista + 1 query de membros', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed?limit=2&category=outros' });
    expect(res.statusCode).toBe(200);
    expect(calls.feedList).toBe(1);
    expect(calls.feedMembers).toBe(1);
  });

  it('cada card recebe só os seus membros, na ordem de score', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed?limit=2&category=jogo' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      clusters: Array<{
        id: string;
        representative: { id: string };
        articles: Array<{ id: string }>;
      }>;
    };
    expect(body.clusters).toHaveLength(2);
    const [cardA, cardB] = body.clusters;
    expect(cardA.id).toBe(clusterRowA.id);
    expect(cardA.articles.map((a) => a.id)).toEqual([memberA1.id, memberA2.id]);
    expect(cardA.representative.id).toBe(memberA1.id);
    expect(cardB.id).toBe(clusterRowB.id);
    expect(cardB.articles.map((a) => a.id)).toEqual([memberB1.id]);
    expect(cardB.representative.id).toBe(memberB1.id);
  });

  it('ordem dos cards segue a lista (não a ordem dos membros)', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed?limit=2&category=base' });
    const body = res.json() as { clusters: Array<{ id: string }> };
    expect(body.clusters.map((c) => c.id)).toEqual([clusterRowA.id, clusterRowB.id]);
  });
});
