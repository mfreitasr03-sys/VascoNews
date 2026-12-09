import { describe, it, expect } from 'vitest';
import { storeArticle } from '../src/ingest/run.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import type { NormalizedArticle } from '../src/ingest/rss.js';
import type { SourceConfig } from '../src/config.js';

// Corrida entre fontes paralelas com o mesmo artigo: o INSERT com
// ON CONFLICT (url_hash) pode violar a UNIQUE(url) (articles_url_key) quando
// outra fonte insere o mesmo link ao mesmo tempo. 23505 deve virar dup_url
// (e a rodada continua), nunca abortar a fonte. Observado de verdade em
// 2026-12-08 na fonte espn-futebol (ingestão #1 da Etapa 1.5).

const source: SourceConfig = {
  slug: 'espn-futebol',
  name: 'ESPN Futebol',
  type: 'rss',
  feed_url: 'https://www.espn.com.br/espn/rss/futebol',
  site_url: 'https://www.espn.com.br/',
  category: 'geral',
  active: true,
};

const article: NormalizedArticle = {
  externalId: '1',
  url: 'https://www.espn.com.br/futebol/artigo/_/id/1/exemplo',
  urlHash: 'a'.repeat(64),
  title: 'Exemplo de artigo',
  excerpt: 'Trecho curto.',
  imageUrl: null,
  publishedAt: new Date('2026-12-08T10:00:00.000Z'),
  lang: 'pt-BR',
  raw: {},
};

function ctxWith(poolQuery: (sql: string) => Promise<unknown>) {
  // Estes testes abortam antes da vinculação de cluster (dup_url ou
  // erro no INSERT), mas o DbContext exige clustering + persons — os
  // valores reais da config (o que a produção passa via loadDbContext).
  const intel = loadIntelligenceConfig();
  return {
    pool: { query: poolQuery } as never,
    categoryIds: new Map([['geral', 'cat-geral']]),
    sourceIds: new Map([['espn-futebol', 'src-espn-futebol']]),
    retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    clustering: intel.clustering,
    persons: intel.relevance.signals.persons,
  };
}

describe('storeArticle — corrida de dedup (23505)', () => {
  it('unique_violation na UNIQUE(url) vira dup_url, sem lançar', async () => {
    const ctx = ctxWith(async (sql: string) => {
      if (sql.includes('INSERT INTO articles')) {
        const err = new Error(
          'duplicate key value violates unique constraint "articles_url_key"',
        ) as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      return { rows: [], rowCount: 0 };
    });
    await expect(storeArticle(ctx, source, article)).resolves.toEqual({ status: 'dup_url' });
  });

  it('ON CONFLICT sem linha (rowCount 0) continua sendo dup_url', async () => {
    const ctx = ctxWith(async () => ({ rows: [], rowCount: 0 }));
    await expect(storeArticle(ctx, source, article)).resolves.toEqual({ status: 'dup_url' });
  });

  it('outro erro de banco continua sendo lançado (não é mascarado)', async () => {
    const ctx = ctxWith(async (sql: string) => {
      if (sql.includes('INSERT INTO articles')) {
        throw new Error('connection terminated');
      }
      return { rows: [], rowCount: 0 };
    });
    await expect(storeArticle(ctx, source, article)).rejects.toThrow('connection terminated');
  });
});
