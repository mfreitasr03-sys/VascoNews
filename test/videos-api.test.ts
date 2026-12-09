import { describe, it, expect, vi, beforeAll } from 'vitest';

// NOTA: teste com pool mockado — NÃO valida o SQL (o mock casa por
// substring e devolve linhas fixas), igual a test/feed.test.ts. A
// validade do SQL de /videos foi verificada contra o Postgres real
// (ver o teste ao vivo em test/videos-live-api.test.ts). O mock aqui
// só testa o formato da resposta, filtros, cursor e 404.
const { videoRow, videoRow2, fakePool } = vi.hoisted(() => {
  const base = {
    description: 'O Vasco venceu por 2 a 0.',
    thumbnail_url: 'https://i3.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg',
    duration_seconds: 754,
    published_at: '2026-12-08T13:00:00.000Z',
    is_live: false,
    embed_allowed: true,
    url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA',
    channel_slug: 'vasco-tv',
    channel_name: 'Vasco TV',
    channel_id: 'UCZD5qcen7lbLPFTjfvdLFcw',
    category_slug: 'jogo',
    category_name: 'Jogo',
    relevance_score: 95,
    raw: { secret: 'nunca-expor' },
  };
  const videoRow = {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    video_id: 'AAAAAAAAAAA',
    title: 'Vasco vence o clássico',
    ...base,
  };
  const videoRow2 = {
    id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    video_id: 'BBBBBBBBBBB',
    title: 'Vasco vence de novo',
    ...base,
    published_at: '2026-12-08T15:00:00.000Z',
    url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB',
    thumbnail_url: 'https://i3.ytimg.com/vi/BBBBBBBBBBB/hqdefault.jpg',
  };
  const fakePool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sources')) {
        return { rows: [{ slug: 'vasco-noticias', name: 'Vasco Notícias', type: 'rss', site_url: 'https://vasconoticias.com.br/', active: true }] };
      }
      if (sql.includes('FROM categories')) {
        return { rows: [{ slug: 'jogo', name: 'Jogo' }] };
      }
      if (sql.includes('article_scores WHERE needs_review')) {
        return { rows: [{ count: '0' }] };
      }
      if (sql.includes('COUNT(*)') && sql.includes('FROM videos')) {
        // /ingestion/status: total (sem JOIN) vs visible (com video_scores).
        if (sql.includes('video_scores')) return { rows: [{ count: '1' }] };
        return { rows: [{ count: '2' }] };
      }
      if (sql.includes('FROM videos v')) {
        if (params?.[0] === 'video-desconhecido' || params?.[0] === '00000000-0000-0000-0000-000000000000') {
          return { rows: [] };
        }
        // Detalhe por video_id devolve 1; lista devolve 2.
        if (sql.includes('WHERE v.video_id = $1') || sql.includes('WHERE v.id = $1')) {
          return { rows: [videoRow] };
        }
        return { rows: [videoRow, videoRow2] };
      }
      if (sql.includes('FROM articles')) return { rows: [] };
      // Ordem importa: as consultas de vídeos/artigos trazem um NOT
      // EXISTS (SELECT 1 FROM content_takedowns ...) no WHERE
      // (retirada — migration 007). O 'SELECT 1' do /health é só ele;
      // se este branch viesse antes, as consultas casariam nele.
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
    on: () => undefined,
  };
  return { videoRow, videoRow2, fakePool };
});

vi.mock('../src/db.js', () => ({
  getPool: () => fakePool,
  closePool: async () => undefined,
}));

import app, { toPublicVideo, DISCLAIMER } from '../src/server.js';

describe('toPublicVideo', () => {
  it('expõe só os campos públicos — nunca raw; traz embed_url e disclaimer', () => {
    const pub = toPublicVideo(videoRow as never);
    expect(pub).not.toHaveProperty('raw');
    expect(pub.video_id).toBe('AAAAAAAAAAA');
    expect(pub.url).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');
    expect(pub.embed_url).toBe('https://www.youtube.com/embed/AAAAAAAAAAA');
    expect(pub.channel.slug).toBe('vasco-tv');
    expect(pub.channel.channel_id).toBe('UCZD5qcen7lbLPFTjfvdLFcw');
    expect(pub.category?.slug).toBe('jogo');
    expect(pub.relevance_score).toBe(95);
    expect(pub.disclaimer).toContain('sem vinculo oficial');
  });
});

describe('GET /videos (pool mockado, sem banco real)', () => {
  beforeAll(async () => {
    await app.ready();
  });

  it('lista vídeos com paginação (2 itens, sem next_cursor no fim)', async () => {
    const res = await app.inject({ method: 'GET', url: '/videos?limit=10' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.videos).toHaveLength(2);
    expect(body.videos[0].video_id).toBe('AAAAAAAAAAA');
    expect(body.next_cursor).toBeNull();
    expect(res.headers['x-vasco-news-disclaimer']).toBe(DISCLAIMER);
  });

  it('alias /api/videos funciona', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/videos?limit=10' });
    expect(res.statusCode).toBe(200);
    expect(res.json().videos).toHaveLength(2);
  });

  it('filtros channel/category/live são aceitos', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/videos?channel=vasco-tv&category=jogo&live=false',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().videos).toHaveLength(2);
  });

  it('live inválido retorna 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/videos?live=talvez' });
    expect(res.statusCode).toBe(400);
  });

  it('cursor inválido retorna 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/videos?cursor=!!!not-base64!!!' });
    expect(res.statusCode).toBe(400);
  });

  it('GET /videos/:id por video_id do YouTube', async () => {
    const res = await app.inject({ method: 'GET', url: '/videos/AAAAAAAAAAA' });
    expect(res.statusCode).toBe(200);
    expect(res.json().video_id).toBe('AAAAAAAAAAA');
  });

  it('GET /videos/:id por UUID interno', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/videos/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().video_id).toBe('AAAAAAAAAAA');
  });

  it('GET /videos/:id desconhecido retorna 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/videos/00000000-0000-0000-0000-000000000000',
    });
    expect(res.statusCode).toBe(404);
  });

  it('GET /videos/:id com formato inválido retorna 404 (não 500)', async () => {
    const res = await app.inject({ method: 'GET', url: '/videos/nao-e-id' });
    expect(res.statusCode).toBe(404);
  });

  it('GET /ingestion/status inclui contagem de vídeos', async () => {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.videos).toEqual({ total: 2, visible: 1, channels: 4 });
  });
});
