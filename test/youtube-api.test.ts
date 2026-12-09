import { describe, it, expect, vi } from 'vitest';
import {
  parseIso8601Duration,
  loadYoutubeApiConfig,
  getQuotaUsedToday,
  addQuotaUsage,
  quotaRemainingToday,
  fetchVideoDetails,
  enrichUnenrichedVideos,
  VIDEOS_LIST_BATCH_SIZE,
} from '../src/ingest/youtube-api.js';

describe('parseIso8601Duration', () => {
  it('PT15M33S -> 933', () => {
    expect(parseIso8601Duration('PT15M33S')).toBe(933);
  });
  it('PT1H2M3S -> 3723', () => {
    expect(parseIso8601Duration('PT1H2M3S')).toBe(3723);
  });
  it('PT45S -> 45; PT2H -> 7200; P1DT2H -> 93600', () => {
    expect(parseIso8601Duration('PT45S')).toBe(45);
    expect(parseIso8601Duration('PT2H')).toBe(7200);
    expect(parseIso8601Duration('P1DT2H')).toBe(93600);
  });
  it('inválido/vazio -> null', () => {
    expect(parseIso8601Duration(undefined)).toBeNull();
    expect(parseIso8601Duration('')).toBeNull();
    expect(parseIso8601Duration('15:33')).toBeNull();
    expect(parseIso8601Duration('PT')).toBeNull();
  });
});

describe('loadYoutubeApiConfig', () => {
  it('padrão 10000 do config/youtube.json', () => {
    expect(loadYoutubeApiConfig().dailyQuotaLimitUnits).toBe(10000);
  });
  it('override por env', () => {
    process.env.YOUTUBE_DAILY_QUOTA_LIMIT_UNITS = '50';
    try {
      expect(loadYoutubeApiConfig().dailyQuotaLimitUnits).toBe(50);
    } finally {
      delete process.env.YOUTUBE_DAILY_QUOTA_LIMIT_UNITS;
    }
  });
  it('arquivo ausente -> padrão 10000 (não quebra)', () => {
    expect(loadYoutubeApiConfig('/tmp/nao-existe-youtube.json').dailyQuotaLimitUnits).toBe(
      10000,
    );
  });
});

describe('cota diária (pool falso)', () => {
  function makePool(used = 0) {
    let stored = used;
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('SELECT units_used')) {
          return { rows: stored > 0 ? [{ units_used: String(stored) }] : [] };
        }
        if (sql.includes('INSERT INTO youtube_api_quota')) {
          stored += 1;
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    };
    return { pool, queries, getStored: () => stored };
  }

  it('sem uso: restante = teto', async () => {
    const { pool } = makePool(0);
    expect(await quotaRemainingToday(pool as never, 10000)).toBe(10000);
  });

  it('addQuotaUsage soma ao dia; restante cai', async () => {
    const { pool, getStored } = makePool(9998);
    await addQuotaUsage(pool as never, 1);
    expect(getStored()).toBe(9999);
    expect(await quotaRemainingToday(pool as never, 10000)).toBe(1);
  });

  it('restante nunca é negativo', async () => {
    const { pool } = makePool(15000);
    expect(await quotaRemainingToday(pool as never, 10000)).toBe(0);
  });

  it('addQuotaUsage com 0 não emite INSERT', async () => {
    const { pool, queries } = makePool(0);
    await addQuotaUsage(pool as never, 0);
    expect(queries).toHaveLength(0);
  });
});

describe('fetchVideoDetails (fetch stubado)', () => {
  it('mapeia duração, ao-vivo e embed por videoId', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 'AAAAAAAAAAA',
            contentDetails: { duration: 'PT12M34S' },
            snippet: { liveBroadcastContent: 'none' },
            status: { embeddable: true },
          },
          {
            id: 'BBBBBBBBBBB',
            contentDetails: { duration: 'PT1H0M5S' },
            snippet: { liveBroadcastContent: 'live' },
            status: { embeddable: false },
          },
        ],
      }),
    })) as unknown as typeof fetch;
    const out = await fetchVideoDetails('chave-teste', ['AAAAAAAAAAA', 'BBBBBBBBBBB'], fetchFn);
    expect(out.get('AAAAAAAAAAA')).toEqual({
      videoId: 'AAAAAAAAAAA',
      durationSeconds: 754,
      isLive: false,
      embedAllowed: true,
    });
    expect(out.get('BBBBBBBBBBB')).toEqual({
      videoId: 'BBBBBBBBBBB',
      durationSeconds: 3605,
      isLive: true,
      embedAllowed: false,
    });
    // videos.list, 1 unidade por chamada (nunca search.list).
    const url = String((fetchFn as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0]);
    expect(url).toContain('/youtube/v3/videos?part=contentDetails,snippet,status');
    expect(url).not.toContain('search');
  });

  it('resposta não-ok vira erro', async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(fetchVideoDetails('chave-teste', ['AAAAAAAAAAA'], fetchFn)).rejects.toThrow(
      'videos.list 403',
    );
  });

  it('lista vazia não chama a API', async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const out = await fetchVideoDetails('chave-teste', [], fetchFn);
    expect(out.size).toBe(0);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('enrichUnenrichedVideos (pool falso + fetch stubado)', () => {
  function makePool(videoIds: string[]) {
    let quota = 0;
    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT video_id FROM videos')) {
          return { rows: videoIds.map((video_id) => ({ video_id })) };
        }
        if (sql.includes('SELECT units_used')) {
          return { rows: quota > 0 ? [{ units_used: String(quota) }] : [] };
        }
        if (sql.includes('INSERT INTO youtube_api_quota')) {
          quota += 1;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE videos')) {
          updates.push({ sql, params });
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    };
    return { pool, updates, getQuota: () => quota };
  }

  it('sem chave: zero chamadas, skippedNoKey', async () => {
    const { pool } = makePool(['AAAAAAAAAAA']);
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const res = await enrichUnenrichedVideos(pool as never, undefined, {
      limitUnits: 10000,
      fetchFn,
    });
    expect(res).toMatchObject({ enriched: 0, calls: 0, quotaUsed: 0, skippedNoKey: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('com chave: 1 chamada para 2 vídeos, 1 unidade, 2 atualizados', async () => {
    const { pool, updates, getQuota } = makePool(['AAAAAAAAAAA', 'BBBBBBBBBBB']);
    const fetchFn = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [
          { id: 'AAAAAAAAAAA', contentDetails: { duration: 'PT10M0S' }, snippet: { liveBroadcastContent: 'none' }, status: { embeddable: true } },
          { id: 'BBBBBBBBBBB', contentDetails: { duration: 'PT5M0S' }, snippet: { liveBroadcastContent: 'none' }, status: { embeddable: true } },
        ],
      }),
    })) as unknown as typeof fetch;
    const res = await enrichUnenrichedVideos(pool as never, 'chave-teste', {
      limitUnits: 10000,
      fetchFn,
    });
    expect(res).toMatchObject({ enriched: 2, calls: 1, quotaUsed: 1, skippedNoQuota: false });
    expect(getQuota()).toBe(1);
    expect(updates).toHaveLength(2);
    expect(updates[0].params).toEqual(['AAAAAAAAAAA', 600, false, true]);
  });

  it('sem cota restante: pula sem chamar a API', async () => {
    const { pool } = makePool(['AAAAAAAAAAA']);
    // Simula cota zerada: teto 1 e uso 1.
    const poolWithQuota = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT video_id FROM videos')) {
          return { rows: [{ video_id: 'AAAAAAAAAAA' }] };
        }
        if (sql.includes('SELECT units_used')) {
          return { rows: [{ units_used: '1' }] };
        }
        return { rowCount: 0, rows: [] };
      },
    };
    void pool;
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const res = await enrichUnenrichedVideos(poolWithQuota as never, 'chave-teste', {
      limitUnits: 1,
      fetchFn,
    });
    expect(res.skippedNoQuota).toBe(true);
    expect(res.calls).toBe(0);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('erro da API vira error no retorno (não exceção)', async () => {
    const { pool } = makePool(['AAAAAAAAAAA']);
    const fetchFn = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch;
    const res = await enrichUnenrichedVideos(pool as never, 'chave-teste', {
      limitUnits: 10000,
      fetchFn,
    });
    expect(res.error).toContain('videos.list 500');
    expect(res.enriched).toBe(0);
  });

  it('lotes de 50: 51 vídeos = 2 chamadas', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `V${String(i).padStart(10, '0')}`);
    const { pool } = makePool(ids);
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) })) as unknown as typeof fetch;
    const res = await enrichUnenrichedVideos(pool as never, 'chave-teste', {
      limitUnits: 10000,
      fetchFn,
    });
    expect(res.calls).toBe(2);
    expect(VIDEOS_LIST_BATCH_SIZE).toBe(50);
  });
});
