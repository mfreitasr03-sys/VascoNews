import { describe, expect, it, vi, beforeEach } from 'vitest';
import { buildVideosUrl, fetchVideos, fetchVideo, ApiError } from '../api';
import { formatVideoDuration } from '../lib/format';
import type { PublicVideo } from '../types';

export const sampleVideo: PublicVideo = {
  id: '11111111-1111-1111-1111-111111111111',
  video_id: 'abcdefghijk',
  title: 'Vasco vence clássico nos pênaltis',
  description: 'Resumo do jogo.',
  thumbnail_url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg',
  duration_seconds: 754,
  published_at: '2026-12-08T10:00:00.000Z',
  is_live: false,
  embed_allowed: true,
  url: 'https://www.youtube.com/watch?v=abcdefghijk',
  embed_url: 'https://www.youtube.com/embed/abcdefghijk',
  channel: {
    slug: 'vasco-tv',
    name: 'Vasco TV',
    channel_id: 'UCZD5qcen7lbLPFTjfvdLFcw',
  },
  category: { slug: 'jogo', name: 'Jogo' },
  relevance_score: 90,
};

function mockFetchJson(body: unknown, ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve(body),
  });
}

describe('buildVideosUrl', () => {
  it('monta limit padrão 20', () => {
    expect(buildVideosUrl({})).toBe('/videos?limit=20');
  });

  it('inclui canal, categoria e ao vivo', () => {
    expect(buildVideosUrl({ channel: 'vasco-tv', category: 'jogo', live: true, limit: 5 })).toBe(
      '/videos?channel=vasco-tv&category=jogo&live=true&limit=5',
    );
  });

  it('inclui cursor', () => {
    expect(buildVideosUrl({ cursor: 'xyz' })).toBe('/videos?cursor=xyz&limit=20');
  });
});

describe('fetchVideos', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('devolve videos e next_cursor da API', async () => {
    const fetchMock = mockFetchJson({ videos: [sampleVideo], next_cursor: 'abc' });
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchVideos({ channel: 'vasco-tv', limit: 5 });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/videos?channel=vasco-tv&limit=5',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
    expect(res.videos).toHaveLength(1);
    expect(res.videos[0]?.channel.name).toBe('Vasco TV');
    expect(res.next_cursor).toBe('abc');
  });

  it('lança ApiError com o status quando a API responde erro', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ error: 'live deve ser true ou false' }, false, 400));
    await expect(fetchVideos({})).rejects.toMatchObject({
      status: 400,
    } satisfies Partial<ApiError>);
  });
});

describe('fetchVideo', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('busca um vídeo pelo id do YouTube', async () => {
    const fetchMock = mockFetchJson(sampleVideo);
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchVideo('abcdefghijk');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/videos/abcdefghijk',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
    expect(res.title).toBe('Vasco vence clássico nos pênaltis');
  });
});

describe('formatVideoDuration', () => {
  it('formata segundos em m:ss e h:mm:ss', () => {
    expect(formatVideoDuration(0)).toBe('0:00');
    expect(formatVideoDuration(65)).toBe('1:05');
    expect(formatVideoDuration(754)).toBe('12:34');
    expect(formatVideoDuration(3723)).toBe('1:02:03');
  });

  it('retorna vazio sem duração válida', () => {
    expect(formatVideoDuration(null)).toBe('');
    expect(formatVideoDuration(undefined)).toBe('');
    expect(formatVideoDuration(-5)).toBe('');
  });
});
