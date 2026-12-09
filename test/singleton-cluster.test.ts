// singleton-cluster.test.ts — cluster de 1 (fix do feed vazio).
//
// Regra: todo artigo pertence a um cluster, mesmo sozinho. O limiar de
// DEDUP NÃO mudou (Jaccard >= 0,85, src/ingest/dedup.ts); a vinculação
// na ingestão segue config/clustering.json (título >= 0,5, ou nome
// próprio compartilhado com título >= 0,25, janela 72h) — PR (C).
//   (a) artigo isolado aparece (ganha cluster de 1 na ingestão);
//   (b) par similar agrupa no mesmo cluster;
//   (c) par diferente não agrupa (dois singletons).
// Backfill: só artigos acima do corte e sem cluster ganham singleton;
// idempotente (2ª rodada cria 0).

import { describe, it, expect } from 'vitest';
import { storeArticle } from '../src/ingest/run.js';
import { backfillSingletonClusters } from '../src/ingest/backfill-clusters.js';
import { TITLE_SIMILARITY_THRESHOLD, titleSimilarity } from '../src/ingest/dedup.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import type { NormalizedArticle } from '../src/ingest/rss.js';
import type { SourceConfig } from '../src/config.js';

const intel = loadIntelligenceConfig();

const source: SourceConfig = {
  slug: 'vasco-noticias',
  name: 'Vasco Notícias',
  type: 'rss',
  feed_url: 'https://vasconoticias.com.br/feed/',
  site_url: 'https://vasconoticias.com.br/',
  category: 'geral',
  active: true,
};

function makeArticle(urlHash: string, title: string): NormalizedArticle {
  return {
    externalId: urlHash.slice(0, 8),
    url: `https://vasconoticias.com.br/${urlHash.slice(0, 8)}/`,
    urlHash,
    title,
    excerpt: 'Trecho curto.',
    imageUrl: null,
    publishedAt: new Date('2026-12-08T10:00:00.000Z'),
    lang: 'pt-BR',
    raw: {},
  };
}

// Pool fake em memória: implementa só as queries que storeArticle usa,
// com a mesma semântica (a checagem de similaridade é feita pelo código
// real, em cima das linhas que o fake devolve).
function makeFakePool() {
  const articles: Array<{ id: string; title: string; urlHash: string; publishedAt: Date }> = [];
  const clusters: Array<{ id: string; rep: string; title: string }> = [];
  const links: Array<{ articleId: string; clusterId: string }> = [];
  let n = 0;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO clusters')) {
        const id = `cluster-${++n}`;
        clusters.push({ id, rep: String(params?.[0]), title: String(params?.[1]) });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO article_clusters')) {
        links.push({ articleId: String(params?.[0]), clusterId: String(params?.[1]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO articles')) {
        const id = `article-${++n}`;
        articles.push({
          id,
          title: String(params?.[4]),
          urlHash: String(params?.[3]),
          publishedAt: params?.[7] as Date,
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.includes('FROM articles a')) {
        // findSimilarInWindow: artigos na janela, exceto o próprio hash.
        // A janela é filtrada pelo SQL em produção; aqui o fake devolve
        // todos e o sameFact (regra de clustering) aplica a janela no
        // código — por isso a linha carrega published_at.
        const rows = [...articles]
          .filter((a) => a.urlHash !== String(params?.[0]))
          .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
          .slice(0, 500)
          .map((a) => ({
            id: a.id,
            title: a.title,
            published_at: a.publishedAt,
            cluster_id: links.find((l) => l.articleId === a.id)?.clusterId ?? null,
          }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { pool, articles, clusters, links };
}

function ctxWith(pool: unknown) {
  return {
    pool: pool as never,
    categoryIds: new Map([['geral', 'cat-geral']]),
    sourceIds: new Map([['vasco-noticias', 'src-vasco-noticias']]),
    retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    clustering: intel.clustering,
    persons: intel.relevance.signals.persons,
  };
}

describe('limiar de similaridade', () => {
  it('o limiar de DEDUP continua 0,85 (a correção não o baixou)', () => {
    expect(TITLE_SIMILARITY_THRESHOLD).toBe(0.85);
  });

  it('a vinculação na ingestão usa a regra de clustering, não o dedup', () => {
    expect(intel.clustering.title_threshold).toBe(0.5);
    expect(intel.clustering.entity_title_threshold).toBe(0.25);
    expect(intel.clustering.window_hours).toBe(72);
  });

  it('par similar do teste tem Jaccard >= 0,85; par diferente tem 0', () => {
    const a = 'Vasco anuncia contratação do atacante Carlos Vinicius por empréstimo';
    const b = 'Vasco anuncia contratação do atacante Carlos Vinicius';
    const c = 'Palmeiras contrata técnico português para 2027';
    expect(titleSimilarity(a, b)).toBeGreaterThanOrEqual(0.85);
    expect(titleSimilarity(a, c)).toBe(0);
  });
});

describe('storeArticle — cluster de 1', () => {
  it('(a) artigo isolado ganha cluster de 1 com ele como representante', async () => {
    const { pool, clusters, links } = makeFakePool();
    const ctx = ctxWith(pool);
    const res = await storeArticle(ctx, source, makeArticle('a'.repeat(64), 'Vasco vence o Flamengo por 2 a 0 em São Januário'));
    expect(res.status).toBe('inserted');
    expect(res.clusterId).toBeDefined();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].rep).toBe('article-1');
    expect(links).toEqual([{ articleId: 'article-1', clusterId: res.clusterId }]);
  });

  it('(b) par similar agrupa no mesmo cluster (sem criar outro)', async () => {
    const { pool, clusters, links } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(
      ctx, source,
      makeArticle('b'.repeat(64), 'Vasco anuncia contratação do atacante Carlos Vinicius por empréstimo'),
    );
    const second = await storeArticle(
      ctx, source,
      makeArticle('c'.repeat(64), 'Vasco anuncia contratação do atacante Carlos Vinicius'),
    );
    expect(second.clusterId).toBe(first.clusterId);
    expect(clusters).toHaveLength(1);
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.clusterId)).toEqual([first.clusterId, first.clusterId]);
  });

  it('(c) par diferente não agrupa: dois singletons', async () => {
    const { pool, clusters, links } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(
      ctx, source,
      makeArticle('d'.repeat(64), 'Vasco vence o Flamengo por 2 a 0 em São Januário'),
    );
    const second = await storeArticle(
      ctx, source,
      makeArticle('e'.repeat(64), 'Palmeiras contrata técnico português para 2027'),
    );
    expect(second.clusterId).not.toBe(first.clusterId);
    expect(clusters).toHaveLength(2);
    expect(links).toHaveLength(2);
  });
});

describe('storeArticle — corte de retenção na inserção', () => {
  it('artigo anterior ao corte (40 dias) NÃO é inserido: too_old, sem INSERT', async () => {
    const { pool, articles, clusters } = makeFakePool();
    const ctx = ctxWith(pool);
    const old = makeArticle('f'.repeat(64), 'Vasco vence o Flamengo por 2 a 0 em São Januário');
    old.publishedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const res = await storeArticle(ctx, source, old);
    expect(res.status).toBe('too_old');
    expect(articles).toHaveLength(0);
    expect(clusters).toHaveLength(0);
  });

  it('artigo exatamente no limite (29 dias) é inserido', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const fresh = makeArticle('0'.repeat(64), 'Vasco vence o Flamengo por 2 a 0 em São Januário');
    fresh.publishedAt = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000);
    const res = await storeArticle(ctx, source, fresh);
    expect(res.status).toBe('inserted');
    expect(articles).toHaveLength(1);
  });

  it('published_at NULL não é cortado (a retenção também não o remove)', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const noDate = makeArticle('1'.repeat(64), 'Vasco vence o Flamengo por 2 a 0 em São Januário');
    noDate.publishedAt = null;
    const res = await storeArticle(ctx, source, noDate);
    expect(res.status).toBe('inserted');
    expect(articles).toHaveLength(1);
  });
});

describe('backfillSingletonClusters', () => {
  it('cria singleton só para acima do corte e sem cluster; 2ª rodada cria 0', async () => {
    const seen: Array<{ sql: string; params?: unknown[] }> = [];
    let call = 0;
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        seen.push({ sql, params });
        if (sql.includes('FROM articles a')) {
          call++;
          // 1ª rodada: 2 candidatos; 2ª rodada: nenhum (idempotente).
          if (call === 1) {
            return {
              rows: [
                { id: 'art-1', title: 'Vasco vence o Flamengo' },
                { id: 'art-2', title: 'Vasco anuncia reforço' },
              ],
              rowCount: 2,
            };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO clusters')) {
          // PR E: o INSERT é multi-linha — o RETURNING devolve 1 linha
          // por tupla de VALUES (params vêm em pares [article_id, title]).
          const n = Math.floor((params?.length ?? 0) / 2);
          return {
            rows: Array.from({ length: n }, (_, i) => ({
              id: `cluster-${seen.length}-${i}`,
              representative_article_id: (params as unknown[])[i * 2],
            })),
            rowCount: n,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const first = await backfillSingletonClusters(pool as never, 50);
    expect(first).toEqual({ examined: 2, created: 2 });
    const second = await backfillSingletonClusters(pool as never, 50);
    expect(second).toEqual({ examined: 0, created: 0 });

    const candidateQuery = seen.find((s) => s.sql.includes('FROM articles a'));
    expect(candidateQuery).toBeDefined();
    // Só acima do corte (COALESCE 0 para sem score) e sem vínculo.
    expect(candidateQuery?.sql).toContain('COALESCE(sc.relevance_score, 0) >= $1');
    expect(candidateQuery?.sql).toContain('NOT EXISTS');
    expect(candidateQuery?.params).toEqual([50]);
  });
});
