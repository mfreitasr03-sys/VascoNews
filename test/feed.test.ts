// NOTA: este teste usa pool mockado e NÃO valida o SQL (o mock casa por
// substring e devolve linhas fixas). A validade do SQL das rotas /feed e
// /clusters/:id foi verificada contra o Postgres real (ver
// ETAPA2-VERIFICACAO.md § endpoints ao vivo). O mock aqui só testa o formato
// da resposta (card por cluster, representante, fontes, cursor, 404).
import { describe, it, expect, vi } from 'vitest';

// vi.mock é hoistado: o mock precisa de valores criados via vi.hoisted.
const { clusterRow, memberRow, memberRow2, fakePool } = vi.hoisted(() => {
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
  const fakePool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM clusters c')) {
        if (params?.[0] === 'cluster-desconhecido') return { rows: [] };
        return { rows: [clusterRow] };
      }
      if (sql.includes('article_clusters ac')) {
        return { rows: [memberRow, memberRow2] };
      }
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  return { clusterRow, memberRow, memberRow2, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app, { encodeFeedCursor, decodeFeedCursor } from '../src/server.js';

describe('cursor do feed', () => {
  it('round-trip encode/decode', () => {
    const c = encodeFeedCursor('2026-12-07T15:00:00.000Z', 95, 'cluster-1');
    expect(decodeFeedCursor(c)).toEqual({
      latestPublishedAt: '2026-12-07T15:00:00.000Z',
      maxRelevance: 95,
      id: 'cluster-1',
    });
  });

  it('aceita Date do driver pg e normaliza para ISO (regressão: página 2 com 500)', () => {
    // O pg devolve timestamptz como Date; interpolar o Date gerava
    // "Mon Dec 07 2026 ..." e o Postgres rejeitava o cursor (22007).
    const c = encodeFeedCursor(new Date('2026-12-07T15:00:00.000Z'), 95, 'cluster-1');
    expect(decodeFeedCursor(c)?.latestPublishedAt).toBe('2026-12-07T15:00:00.000Z');
  });

  it('cursor inválido retorna null', () => {
    expect(decodeFeedCursor('!!!not-base64!!!')).toBeNull();
  });
});

describe('GET /feed', () => {
  it('retorna um card por cluster, com representante, fontes e artigos', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      clusters: Array<{
        id: string;
        title: string;
        relevance: number;
        primary_category: string;
        representative: { id: string };
        sources: Array<{ slug: string }>;
        articles: Array<{ id: string }>;
      }>;
      next_cursor: string | null;
    };
    expect(body.clusters).toHaveLength(1);
    const card = body.clusters[0];
    expect(card.id).toBe(clusterRow.id);
    expect(card.relevance).toBe(95);
    expect(card.primary_category).toBe('mercado-da-bola');
    expect(card.representative.id).toBe(memberRow.id);
    expect(card.sources.map((s) => s.slug).sort()).toEqual(['torcedores', 'vasco-noticias']);
    expect(card.articles).toHaveLength(2);
    expect(body.next_cursor).toBeNull();
    expect(res.headers['x-vasco-news-disclaimer']).toBeDefined();
  });

  it('alias /api/feed funciona', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/feed?limit=5' });
    expect(res.statusCode).toBe(200);
    expect(res.json().clusters).toHaveLength(1);
  });

  it('cursor inválido retorna 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/feed?cursor=!!!' });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /clusters/:id', () => {
  it('retorna o detalhe com todos os artigos do cluster', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/clusters/${clusterRow.id}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id: string; articles: Array<{ id: string }> };
    expect(body.id).toBe(clusterRow.id);
    expect(body.articles).toHaveLength(2);
  });

  it('cluster inexistente retorna 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/clusters/cluster-desconhecido' });
    expect(res.statusCode).toBe(404);
  });
});
