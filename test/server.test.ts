import { describe, it, expect, vi, beforeAll } from 'vitest';

// vi.mock é hoistado: o mock precisa de valores criados via vi.hoisted.
const { articleRow, fakePool } = vi.hoisted(() => {
  const articleRow = {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Vasco vence o clássico',
    excerpt: 'O Vasco venceu por 2 a 0.',
    image_url: 'https://exemplo.com/img.jpg',
    published_at: '2026-12-08T13:00:00.000Z',
    url: 'https://vasconoticias.com.br/vasco-vence-classico/',
    source_slug: 'vasco-noticias',
    source_name: 'Vasco Notícias',
    category_slug: 'jogo',
    category_name: 'Jogo',
    raw: { secret: 'nunca-expor' },
  };
  const fakePool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sources')) {
        return { rows: [{ slug: 'vasco-noticias', name: 'Vasco Notícias', type: 'rss', site_url: 'https://vasconoticias.com.br/', active: true }] };
      }
      if (sql.includes('FROM categories')) {
        return { rows: [{ slug: 'jogo', name: 'Jogo' }] };
      }
      // Ordem importa: as consultas de artigos trazem um NOT EXISTS
      // (SELECT 1 FROM content_takedowns ...) no WHERE (retirada —
      // migration 007). O 'SELECT 1' do /health é só ele; se o branch
      // 'SELECT 1' viesse antes, as consultas de artigos casariam nele.
      if (sql.includes('FROM articles')) return { rows: [articleRow] };
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  return { articleRow, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app, { encodeCursor, decodeCursor, toPublicArticle, DISCLAIMER } from '../src/server.js';

describe('cursor de paginação', () => {
  it('round-trip encode/decode', () => {
    const c = encodeCursor('2026-12-08T13:00:00.000Z', 'abc-123');
    expect(decodeCursor(c)).toEqual({ publishedAt: '2026-12-08T13:00:00.000Z', id: 'abc-123' });
  });

  it('cursor inválido retorna null', () => {
    expect(decodeCursor('!!!not-base64!!!')).toBeNull();
  });

  it('aceita Date do driver pg e normaliza para ISO (regressão: página 2 com 500)', () => {
    const c = encodeCursor(new Date('2026-12-08T13:00:00.000Z'), 'abc-123');
    expect(decodeCursor(c)).toEqual({ publishedAt: '2026-12-08T13:00:00.000Z', id: 'abc-123' });
  });
});

describe('toPublicArticle', () => {
  it('expõe só título/trecho/miniatura/fonte/data/link — nunca raw', () => {
    const pub = toPublicArticle(articleRow as never);
    expect(pub).not.toHaveProperty('raw');
    expect(pub.title).toBe('Vasco vence o clássico');
    expect(pub.url).toBe('https://vasconoticias.com.br/vasco-vence-classico/');
    expect(pub.source.slug).toBe('vasco-noticias');
    expect(pub.disclaimer).toContain('sem vinculo oficial');
  });
});

describe('API (pool mockado, sem banco real)', () => {
  beforeAll(async () => {
    await app.ready();
  });

  it('GET /health responde ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
  });

  it('GET /api/articles lista artigos públicos com disclaimer no header', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/articles' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.articles).toHaveLength(1);
    expect(body.articles[0]).not.toHaveProperty('raw');
    expect(res.headers['x-vasco365-disclaimer']).toBe(DISCLAIMER);
    expect(res.headers['x-vasco-news-disclaimer']).toBe(DISCLAIMER);
  });

  it('GET /articles aceita filtros por fonte e data', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/articles?source=vasco-noticias&from=2026-12-01&to=2026-12-31',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().articles).toHaveLength(1);
  });

  it('GET /articles com data inválida retorna 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/articles?from=nao-e-data' });
    expect(res.statusCode).toBe(400);
  });

  it('GET /ingestion/status retorna última coleta por fonte', async () => {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.summary.total).toBe(1);
    expect(body.sources[0].slug).toBe('vasco-noticias');
  });

  it('GET /sources (contrato mínimo) lista fontes', async () => {
    const res = await app.inject({ method: 'GET', url: '/sources' });
    expect(res.statusCode).toBe(200);
    expect(res.json().sources[0].slug).toBe('vasco-noticias');
  });

  it('GET /api/categories lista categorias', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/categories' });
    expect(res.statusCode).toBe(200);
    expect(res.json().categories[0].slug).toBe('jogo');
  });

  it('GET /categories (alias sem /api, Etapa 3) lista categorias', async () => {
    const res = await app.inject({ method: 'GET', url: '/categories' });
    expect(res.statusCode).toBe(200);
    expect(res.json().categories[0].slug).toBe('jogo');
  });

  it('CORS: GET responde Access-Control-Allow-Origin * (Etapa 3)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/feed',
      headers: { origin: 'http://localhost:4173' },
    });
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('CORS: OPTIONS responde 204 com os headers (Etapa 3)', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/feed',
      headers: { origin: 'http://localhost:4173' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-methods']).toContain('GET');
  });

  it('GET /api/articles/:id retorna o artigo', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/articles/11111111-1111-1111-1111-111111111111',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().title).toBe('Vasco vence o clássico');
  });
});
