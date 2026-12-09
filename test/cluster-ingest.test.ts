// cluster-ingest.test.ts — PR (C): a vinculação de cluster NA INGESTÃO
// compara nomes próprios.
//
// Achado da investigação: o clustering em lote (src/intelligence/run.ts,
// runClustering) já recebia os nomes de config/squad.json via loader —
// mas a ingestão (src/ingest/run.ts, storeArticle) vinculava só por
// Jaccard >= 0,85 em 48h (limiar de dedup) e IGNORAVA nomes próprios:
// dois artigos do mesmo fato com Jaccard baixo viravam singletons
// separados, e só o `npm run cluster` os uniria — que não roda sozinho
// em produção. Desde esta PR, storeArticle usa a mesma regra do
// clustering em lote (config/clustering.json, via sameFact): título
// >= 0,5, OU nome próprio compartilhado com título >= 0,25, janela 72h.
// O limiar de DEDUP (0,85) NÃO mudou — ele decide duplicata, não cluster.
//
// Pool fake em memória (mesmo padrão de test/singleton-cluster.test.ts):
// implementa só as queries que storeArticle usa, com a mesma semântica
// (a checagem de mesmo-fato é feita pelo código real, em cima das linhas
// que o fake devolve).

import { describe, it, expect } from 'vitest';
import { storeArticle } from '../src/ingest/run.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { titleSimilarity } from '../src/ingest/dedup.js';
import type { NormalizedArticle } from '../src/ingest/rss.js';
import type { SourceConfig } from '../src/config.js';

const intel = loadIntelligenceConfig();
const cfg = intel.clustering;
const persons = intel.relevance.signals.persons;

const source: SourceConfig = {
  slug: 'vasco-noticias',
  name: 'Vasco Notícias',
  type: 'rss',
  feed_url: 'https://vasconoticias.com.br/feed/',
  site_url: 'https://vasconoticias.com.br/',
  category: 'outros',
  active: true,
};

function makeArticle(urlHash: string, title: string, publishedAt: Date): NormalizedArticle {
  return {
    externalId: urlHash.slice(0, 8),
    url: `https://vasconoticias.com.br/${urlHash.slice(0, 8)}/`,
    urlHash,
    title,
    excerpt: 'Trecho curto.',
    imageUrl: null,
    publishedAt,
    lang: 'pt-BR',
    raw: {},
  };
}

// Mesmo fake pool de test/singleton-cluster.test.ts (linhas com
// published_at, para o sameFact aplicar a janela no código).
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

function ctxWith(pool: unknown, personsOverride?: string[]) {
  return {
    pool: pool as never,
    categoryIds: new Map([['outros', 'cat-outros']]),
    sourceIds: new Map([['vasco-noticias', 'src-vasco-noticias']]),
    retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    clustering: cfg,
    persons: personsOverride ?? persons,
  };
}

const T0 = new Date('2026-12-07T10:00:00.000Z');
const T0_PLUS_5H = new Date('2026-12-07T15:00:00.000Z');

describe('storeArticle — clustering por nomes próprios na ingestão', () => {
  it('par Robert Renan (Jaccard 0,33, mesmo fato) agrupa na ingestão', async () => {
    // Exemplo da nota de config/clustering.json (títulos reais no espírito
    // da nota; Jaccard baixo, nome próprio em comum).
    const a = 'Vasco anuncia a compra de Robert Renan';
    const b = 'Robert Renan comemora permanência no Vasco';
    expect(titleSimilarity(a, b)).toBeLessThan(cfg.title_threshold);
    expect(titleSimilarity(a, b)).toBeGreaterThanOrEqual(cfg.entity_title_threshold);

    const { pool, clusters, links } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle('a'.repeat(64), a, T0));
    const second = await storeArticle(ctx, source, makeArticle('b'.repeat(64), b, T0_PLUS_5H));
    expect(second.status).toBe('inserted');
    expect(second.clusterId).toBe(first.clusterId);
    expect(clusters).toHaveLength(1);
    expect(links).toHaveLength(2);
  });

  it('sem a lista de nomes, o mesmo par NÃO agrupa (a fonte importa)', async () => {
    // Pina a fiação: o mecanismo por entidades depende da lista de nomes
    // (config/squad.json via loader). Com a lista vazia — o sintoma que
    // a PR #6 teria causado se o loader não a preenchesse — o par vira
    // dois singletons.
    const { pool, clusters } = makeFakePool();
    const ctx = ctxWith(pool, []);
    const first = await storeArticle(
      ctx, source,
      makeArticle('c'.repeat(64), 'Vasco anuncia a compra de Robert Renan', T0),
    );
    const second = await storeArticle(
      ctx, source,
      makeArticle('d'.repeat(64), 'Robert Renan comemora permanência no Vasco', T0_PLUS_5H),
    );
    expect(second.clusterId).not.toBe(first.clusterId);
    expect(clusters).toHaveLength(2);
  });

  it('a lista de nomes da ingestão vem de config/squad.json (via loader)', async () => {
    // O loader soma squad + market_targets em signals.persons; é essa
    // lista que loadDbContext passa para storeArticle em produção.
    expect(persons).toContain('robert renan');
    expect(persons).toContain('breno sales');
    expect(persons).toContain('kaio cesar');
    expect(persons.length).toBeGreaterThan(20);
  });

  it('dois jogadores diferentes não agrupam (mesmas palavras genéricas)', async () => {
    const { pool, clusters } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(
      ctx, source,
      makeArticle('e'.repeat(64), 'Vasco planeja renovar contrato de Puma Rodríguez até 2028', T0),
    );
    const second = await storeArticle(
      ctx, source,
      makeArticle('f'.repeat(64), 'Vasco busca renovação de contrato com Cauan Barros', T0_PLUS_5H),
    );
    expect(second.clusterId).not.toBe(first.clusterId);
    expect(clusters).toHaveLength(2);
  });

  it('par com título similar (Jaccard >= 0,5, sem nome próprio) agrupa', async () => {
    const a = 'Vasco vence o Flamengo por 2 a 0 em São Januário';
    const b = 'Vasco vence o Flamengo por 2 a 0';
    expect(titleSimilarity(a, b)).toBeGreaterThanOrEqual(cfg.title_threshold);
    const { pool, clusters } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle('0'.repeat(64), a, T0));
    const second = await storeArticle(ctx, source, makeArticle('1'.repeat(64), b, T0_PLUS_5H));
    expect(second.clusterId).toBe(first.clusterId);
    expect(clusters).toHaveLength(1);
  });

  it('mesmo nome, fora da janela de 72h, NÃO agrupa', async () => {
    const { pool, clusters } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(
      ctx, source,
      makeArticle('2'.repeat(64), 'Vasco anuncia a compra de Robert Renan', new Date('2026-12-01T10:00:00.000Z')),
    );
    const second = await storeArticle(
      ctx, source,
      makeArticle('3'.repeat(64), 'Robert Renan comemora permanência no Vasco', new Date('2026-12-04T18:00:00.000Z')),
    );
    expect(second.clusterId).not.toBe(first.clusterId);
    expect(clusters).toHaveLength(2);
  });
});
