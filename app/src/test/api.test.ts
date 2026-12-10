import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  API_BASE,
  buildArticlesUrl,
  buildFeedUrl,
  fetchArticle,
  fetchFeed,
  ApiError,
} from '../api';

const sampleFeed = {
  clusters: [
    {
      id: 'c1',
      title: 'Vasco vence clássico',
      summary: 'Resumo curto.',
      relevance: 100,
      primary_category: 'jogo',
      published_at: '2026-12-08T10:00:00.000Z',
      representative: {
        id: 'a1',
        title: 'Vasco vence clássico',
        excerpt: 'Resumo curto.',
        image_url: null,
        published_at: '2026-12-08T10:00:00.000Z',
        url: 'https://exemplo.com/a1',
        source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
        category: { slug: 'jogo', name: 'Jogo' },
        relevance_score: 100,
      },
      sources: [{ slug: 'vasco-noticias', name: 'Vasco Notícias' }],
      articles: [],
    },
  ],
  next_cursor: 'abc123',
};

function mockFetchJson(body: unknown, ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve(body),
  });
}

describe('API_BASE', () => {
  it('tem default documentado para dev local quando VITE_API_URL não está definida', () => {
    // Em teste, VITE_API_URL não é definida: o default é localhost:3000.
    expect(API_BASE).toBe('http://localhost:3000');
  });
});

describe('buildFeedUrl', () => {
  it('monta limit padrão 20', () => {
    expect(buildFeedUrl({})).toBe('/feed?limit=20');
  });
  it('inclui categoria e cursor', () => {
    expect(buildFeedUrl({ category: 'jogo', cursor: 'xyz', limit: 5 })).toBe(
      '/feed?category=jogo&cursor=xyz&limit=5',
    );
  });
});

describe('buildArticlesUrl', () => {
  it('monta busca com q e fonte', () => {
    expect(buildArticlesUrl({ q: 'vasco', source: 'espn-brasil' })).toBe(
      '/articles?q=vasco&source=espn-brasil&limit=20',
    );
  });
});

describe('fetchFeed', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('devolve clusters e next_cursor da API', async () => {
    const fetchMock = mockFetchJson(sampleFeed);
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchFeed({ limit: 5 });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/feed?limit=5',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
    expect(res.clusters).toHaveLength(1);
    expect(res.clusters[0]?.title).toBe('Vasco vence clássico');
    expect(res.next_cursor).toBe('abc123');
  });

  it('lança ApiError com o status quando a API responde erro', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ error: 'cursor invalido' }, false, 400));
    await expect(fetchFeed({ cursor: 'invalido' })).rejects.toMatchObject({
      status: 400,
    } satisfies Partial<ApiError>);
  });

  it('lança ApiError status 0 quando não há rede', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(fetchFeed({})).rejects.toMatchObject({ status: 0 });
  });
});

describe('fetchArticle (matéria completa)', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('busca o detalhe com full_text, autor e base de republicação', async () => {
    const detail = {
      id: 'a1',
      title: 'Vasco avança por Kaio César',
      excerpt: 'Trecho.',
      image_url: null,
      published_at: '2026-12-09T12:26:19.000Z',
      url: 'https://exemplo.com/a1',
      source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
      category: { slug: 'saf', name: 'SAF' },
      full_text: 'Texto integral.',
      original_author: 'Altair Alves',
      republication_basis: 'excecao_art46',
      republicado_integral: true,
    };
    const fetchMock = mockFetchJson(detail);
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchArticle('a1');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/articles/a1',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
    expect(res.full_text).toBe('Texto integral.');
    expect(res.original_author).toBe('Altair Alves');
    expect(res.republicado_integral).toBe(true);
  });
});
