import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'rss-parser';
import {
  extractVideoId,
  normalizeYoutubeRssItem,
  storeVideo,
  isRetryableFeedError,
  type NormalizedVideo,
} from '../src/ingest/youtube-rss.js';
import type { YoutubeChannel } from '../src/ingest/youtube-channels.js';

// Parser com os MESMOS campos customizados de src/ingest/youtube-rss.ts
// (o módulo não exporta o parser — o precedente é test/rss.test.ts, que
// também monta o próprio Parser com os campos do módulo).
const parser = new Parser({
  customFields: {
    item: [
      ['media:group', 'mediaGroup'],
      ['yt:videoId', 'videoId'],
      ['yt:channelId', 'ytChannelId'],
    ],
  },
});

const channel: YoutubeChannel = {
  slug: 'canal-do-pedrosa',
  name: 'Canal do Pedrosa',
  handle: '@canaldopedrosa',
  channel_id: 'UCYso1FunnN8smnrhdcqpWbQ',
  category: 'outros',
  active: true,
};

async function loadFixture() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const xml = readFileSync(path.join(dir, 'fixtures', 'youtube-feed-sample.xml'), 'utf8');
  return parser.parseString(xml);
}

describe('extractVideoId', () => {
  it('yt:videoId tem prioridade', () => {
    expect(extractVideoId({ videoId: 'zbt5uYGPpSQ' } as never)).toBe('zbt5uYGPpSQ');
  });

  it('cai para o id yt:video:<id>', () => {
    expect(extractVideoId({ id: 'yt:video:zbt5uYGPpSQ' } as never)).toBe('zbt5uYGPpSQ');
  });

  it('cai para o link watch?v=', () => {
    expect(
      extractVideoId({ link: 'https://www.youtube.com/watch?v=zbt5uYGPpSQ' } as never),
    ).toBe('zbt5uYGPpSQ');
  });

  it('cai para o link /shorts/<id>', () => {
    expect(
      extractVideoId({ link: 'https://www.youtube.com/shorts/35pveEqLGQQ' } as never),
    ).toBe('35pveEqLGQQ');
  });

  it('sem nenhuma fonte de id retorna null', () => {
    expect(extractVideoId({ title: 'sem id' } as never)).toBeNull();
  });
});

describe('normalizeYoutubeRssItem (fixture local, sem rede)', () => {
  it('normaliza os 2 itens válidos e descarta sem título e de outro canal', async () => {
    const feed = await loadFixture();
    const items = feed.items
      .map((i) => normalizeYoutubeRssItem(i as never, channel, 280))
      .filter((x): x is NormalizedVideo => x !== null);
    expect(items).toHaveLength(2);
  });

  it('título, descrição, miniatura e data do primeiro item (saída real do probe)', async () => {
    const feed = await loadFixture();
    const first = normalizeYoutubeRssItem(feed.items[0] as never, channel, 280)!;
    expect(first.videoId).toBe('zbt5uYGPpSQ');
    expect(first.title).toContain('KAIO PANTALEÃO');
    expect(first.description).toContain('SE INSCREVA');
    expect(first.thumbnailUrl).toBe('https://i3.ytimg.com/vi/zbt5uYGPpSQ/hqdefault.jpg');
    expect(first.url).toBe('https://www.youtube.com/watch?v=zbt5uYGPpSQ');
    expect(first.channelSlug).toBe('canal-do-pedrosa');
    expect(first.channelName).toBe('Canal do Pedrosa');
    expect(first.publishedAt?.toISOString()).toBe('2026-12-09T00:14:45.000Z');
  });

  it('link /shorts/ vira URL de watch canônica; descrição vazia vira string vazia', async () => {
    const feed = await loadFixture();
    const shorts = normalizeYoutubeRssItem(feed.items[1] as never, channel, 280)!;
    expect(shorts.videoId).toBe('35pveEqLGQQ');
    expect(shorts.url).toBe('https://www.youtube.com/watch?v=35pveEqLGQQ');
    expect(shorts.description).toBe('');
    expect(shorts.thumbnailUrl).toBe('https://i4.ytimg.com/vi/35pveEqLGQQ/hqdefault.jpg');
  });

  it('descrição maior que 280 é truncada', async () => {
    const feed = await loadFixture();
    const item = feed.items[0] as never;
    const normalized = normalizeYoutubeRssItem(
      {
        ...(item as unknown as Record<string, unknown>),
        mediaGroup: {
          'media:description': ['palavra '.repeat(60)],
          'media:thumbnail': [{ $: { url: 'https://i3.ytimg.com/vi/zbt5uYGPpSQ/hqdefault.jpg' } }],
        },
      } as never,
      channel,
      280,
    )!;
    expect(normalized.description.length).toBeLessThanOrEqual(281);
    expect(normalized.description.endsWith('…')).toBe(true);
  });
});

describe('isRetryableFeedError', () => {
  it('5xx e 429 valem retry; 4xx não', () => {
    expect(isRetryableFeedError(new Error('Status code 503'))).toBe(true);
    expect(isRetryableFeedError(new Error('Status code 500'))).toBe(true);
    expect(isRetryableFeedError(new Error('Status code 429'))).toBe(true);
    expect(isRetryableFeedError(new Error('Status code 404'))).toBe(false);
    expect(isRetryableFeedError(new Error('Status code 403'))).toBe(false);
  });

  it('falhas de rede transitórias valem retry', () => {
    const err = new Error('socket hang up') as Error & { code: string };
    err.code = 'ECONNRESET';
    expect(isRetryableFeedError(err)).toBe(true);
    const dns = new Error('getaddrinfo') as Error & { code: string };
    dns.code = 'EAI_AGAIN';
    expect(isRetryableFeedError(dns)).toBe(true);
  });

  it('erro sem código nem status não vale retry', () => {
    expect(isRetryableFeedError(new Error('outra coisa'))).toBe(false);
    expect(isRetryableFeedError('string')).toBe(false);
  });
});

describe('storeVideo (pool falso)', () => {
  function makePool() {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let inserts = 0;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        // storeVideo faz 2 SELECTs antes do INSERT (video_id, depois a
        // guarda de título): sem vídeo prévio, os dois voltam vazios.
        if (sql.trimStart().startsWith('SELECT')) return { rowCount: 0, rows: [] };
        // 1ª inserção ok, 2ª é duplicata (ON CONFLICT DO NOTHING).
        inserts++;
        if (inserts === 1) return { rowCount: 1, rows: [{ id: 'vid-1' }] };
        return { rowCount: 0, rows: [] };
      },
    };
    return { pool, queries };
  }

  const video: NormalizedVideo = {
    videoId: 'zbt5uYGPpSQ',
    channelId: 'UCYso1FunnN8smnrhdcqpWbQ',
    channelSlug: 'canal-do-pedrosa',
    channelName: 'Canal do Pedrosa',
    title: 'Vasco vence o clássico',
    description: 'O Vasco venceu por 2 a 0.',
    thumbnailUrl: 'https://i3.ytimg.com/vi/zbt5uYGPpSQ/hqdefault.jpg',
    url: 'https://www.youtube.com/watch?v=zbt5uYGPpSQ',
    publishedAt: new Date(),
  };

  it('insere e depois conta como duplicata (mesmo video_id)', async () => {
    const { pool } = makePool();
    const first = await storeVideo(pool as never, video, new Date(Date.now() - 60_000));
    expect(first.status).toBe('inserted');
    expect(first.id).toBe('vid-1');
    const second = await storeVideo(pool as never, video, new Date(Date.now() - 60_000));
    expect(second.status).toBe('dup');
  });

  it('vídeo anterior ao corte de retenção nem é inserido (too_old)', async () => {
    const { pool, queries } = makePool();
    const old = { ...video, publishedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) };
    const res = await storeVideo(pool as never, old, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
    expect(res.status).toBe('too_old');
    expect(queries).toHaveLength(0);
  });

  it('published_at NULL nunca é cortado', async () => {
    const { pool } = makePool();
    const noDate = { ...video, publishedAt: null };
    const res = await storeVideo(pool as never, noDate, new Date());
    expect(res.status).toBe('inserted');
  });

  it('erro 23505 (corrida) vira dup, não exceção', async () => {
    const pool = {
      query: async (sql: string) => {
        // Os SELECTs da guarda voltam vazios; só o INSERT viola a UNIQUE.
        if (sql.trimStart().startsWith('SELECT')) return { rowCount: 0, rows: [] };
        const err = new Error('duplicate key') as Error & { code: string };
        err.code = '23505';
        throw err;
      },
    };
    const res = await storeVideo(pool as never, video, new Date(Date.now() - 60_000));
    expect(res.status).toBe('dup');
  });

  it('mesmo título no mesmo canal dentro de 72h vira dup_title sem INSERT', async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('WHERE video_id')) return { rowCount: 0, rows: [] };
        // Guarda de título: já existe o vídeo com o mesmo título.
        return {
          rowCount: 1,
          rows: [{ title: 'Vasco vence o clássico', published_at: new Date() }],
        };
      },
    };
    const res = await storeVideo(pool as never, video, new Date(Date.now() - 60_000));
    expect(res.status).toBe('dup_title');
    expect(queries.some((q) => q.trimStart().startsWith('INSERT'))).toBe(false);
  });
});
