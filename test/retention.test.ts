import { describe, it, expect, vi, afterEach } from 'vitest';
import { runRetention, retentionCutoff } from '../src/ingest/retention.js';
import { loadConfig } from '../src/config.js';

// Etapa 3.5 — retenção (DATA_RETENTION_DAYS, padrão 30).
// O pool aqui é falso: registra as queries e devolve rowCounts fixos por
// tabela, para provar a ordem e o corte sem banco real. A prova contra o
// banco local (log da época removido do repositório na limpeza).

function makeFakePool() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const rowCounts: Record<string, number> = {
    article_scores: 3,
    article_categories: 3,
    article_clusters: 2,
    favorites: 1,
    articles: 3,
    video_scores: 2,
    videos: 2,
    clusters: 1,
  };
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      for (const [table, count] of Object.entries(rowCounts)) {
        if (sql.includes(`DELETE FROM ${table}`)) {
          return { rowCount: count, rows: [] };
        }
      }
      return { rowCount: 0, rows: [] };
    },
    release: () => undefined,
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rowCount: 0, rows: [] }),
  };
  return { pool, client, queries };
}

describe('retentionCutoff', () => {
  it('30 dias atrás, com margem de 1 minuto', () => {
    const before = Date.now();
    const cutoff = retentionCutoff(30);
    const expected = before - 30 * 24 * 60 * 60 * 1000;
    expect(Math.abs(cutoff.getTime() - expected)).toBeLessThan(60_000);
  });
});

describe('runRetention (pool falso)', () => {
  it('apaga dependentes, depois os artigos, depois os clusters órfãos — numa transação', async () => {
    const { pool, queries } = makeFakePool();
    const result = await runRetention(pool as never, 30);

    expect(result.deletedArticles).toBe(3);
    expect(result.deletedScores).toBe(3);
    expect(result.deletedCategories).toBe(3);
    expect(result.deletedClusterLinks).toBe(2);
    expect(result.deletedFavorites).toBe(1);
    expect(result.deletedOrphanClusters).toBe(1);
    expect(result.retentionDays).toBe(30);
    // Etapa 3.7 — vídeos seguem a mesma regra de retenção.
    expect(result.deletedVideos).toBe(2);
    expect(result.deletedVideoScores).toBe(2);

    const sqls = queries.map((q) => q.sql);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    // Ordem: dependentes antes dos artigos; órfãos por último.
    const idx = (frag: string) => sqls.findIndex((s) => s.includes(frag));
    expect(idx('DELETE FROM article_scores')).toBeLessThan(idx('DELETE FROM articles'));
    expect(idx('DELETE FROM article_categories')).toBeLessThan(idx('DELETE FROM articles'));
    expect(idx('DELETE FROM article_clusters')).toBeLessThan(idx('DELETE FROM articles'));
    expect(idx('DELETE FROM favorites')).toBeLessThan(idx('DELETE FROM articles'));
    expect(idx('DELETE FROM clusters')).toBeGreaterThan(idx('DELETE FROM articles'));
    // Vídeos: scores antes dos vídeos; vídeos depois dos artigos e
    // antes dos clusters órfãos.
    expect(idx('DELETE FROM video_scores')).toBeLessThan(idx('DELETE FROM videos'));
    expect(idx('DELETE FROM videos')).toBeGreaterThan(idx('DELETE FROM articles'));
    expect(idx('DELETE FROM videos')).toBeLessThan(idx('DELETE FROM clusters'));
  });

  it('o corte respeita o prazo informado (7 dias ≠ 30 dias)', async () => {
    const { pool, queries } = makeFakePool();
    await runRetention(pool as never, 7);
    const articleDelete = queries.find((q) => q.sql.startsWith('DELETE FROM articles'));
    const cutoff = articleDelete?.params[0] as Date;
    expect(cutoff).toBeInstanceOf(Date);
    const ageMs = Date.now() - cutoff.getTime();
    expect(ageMs).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
    expect(ageMs).toBeLessThan(8 * 24 * 60 * 60 * 1000);
  });

  it('nunca apaga artigos com published_at NULL (o WHERE exige NOT NULL)', async () => {
    const { pool, queries } = makeFakePool();
    await runRetention(pool as never, 30);
    const articleDelete = queries.find((q) => q.sql.startsWith('DELETE FROM articles'));
    expect(articleDelete?.sql).toContain('published_at IS NOT NULL');
  });

  it('nunca apaga vídeos com published_at NULL (mesma regra)', async () => {
    const { pool, queries } = makeFakePool();
    await runRetention(pool as never, 30);
    const videoDelete = queries.find((q) => q.sql.startsWith('DELETE FROM videos'));
    expect(videoDelete?.sql).toContain('published_at IS NOT NULL');
    const scoreDelete = queries.find((q) => q.sql.includes('DELETE FROM video_scores'));
    expect(scoreDelete?.sql).toContain('video_id IN (');
    expect(scoreDelete?.sql).toContain('SELECT id FROM videos');
    expect(scoreDelete?.sql).toContain('published_at IS NOT NULL');
    expect(scoreDelete?.params[0]).toBeInstanceOf(Date);
  });

  it('o SQL dos dependentes usa article_id IN (subselect de artigos antigos)', async () => {
    const { pool, queries } = makeFakePool();
    await runRetention(pool as never, 30);
    for (const table of ['article_scores', 'article_categories', 'article_clusters', 'favorites']) {
      const del = queries.find((q) => q.sql.includes(`DELETE FROM ${table}`));
      expect(del?.sql).toContain('article_id IN (');
      expect(del?.sql).toContain('SELECT id FROM articles');
      expect(del?.sql).toContain('published_at IS NOT NULL');
      expect(del?.params[0]).toBeInstanceOf(Date);
    }
  });

  it('em erro, faz ROLLBACK e propaga', async () => {
    const { pool, client, queries } = makeFakePool();
    const failing = {
      ...client,
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('DELETE FROM articles')) throw new Error('banco caiu');
        return client.query(sql, params);
      },
    };
    const badPool = { connect: async () => failing, query: async () => ({ rowCount: 0, rows: [] }) };
    await expect(runRetention(badPool as never, 30)).rejects.toThrow('banco caiu');
    expect(queries.map((q) => q.sql)).toContain('ROLLBACK');
    expect(queries.map((q) => q.sql)).not.toContain('COMMIT');
    void pool;
  });
});

describe('DATA_RETENTION_DAYS no config', () => {
  const original = process.env.DATA_RETENTION_DAYS;

  afterEach(() => {
    if (original === undefined) delete process.env.DATA_RETENTION_DAYS;
    else process.env.DATA_RETENTION_DAYS = original;
    vi.unstubAllEnvs();
  });

  it('padrão é 30 quando o env não existe', () => {
    delete process.env.DATA_RETENTION_DAYS;
    expect(loadConfig().dataRetentionDays).toBe(30);
  });

  it('lê o env quando configurado', () => {
    process.env.DATA_RETENTION_DAYS = '7';
    expect(loadConfig().dataRetentionDays).toBe(7);
  });

  it('valor inválido volta para o padrão 30', () => {
    process.env.DATA_RETENTION_DAYS = 'zero';
    expect(loadConfig().dataRetentionDays).toBe(30);
  });
});
