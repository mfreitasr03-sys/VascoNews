// ingest-dedup-variante-url.test.ts — dedup por (fonte, título, published_at).
//
// Causa-raiz (produção, 2026-12-10): o Vasco Notícias usa permalink
// /%categoria%/%slug%/ e a categoria primária do post muda. O mesmo post
// "Vasco avança por Kaio César e discute empréstimo com o Al-Hilal" foi
// ingerido duas vezes — 39e6ac32 como /noticias/<slug>/ e 4c64513f como
// /exclusivas/<slug>/, mesmo título, mesma fonte e mesmo published_at
// (2026-12-09T12:26:19Z) — e o mesmo par se repetiu em "Torcida do Vasco
// escolhe favorito para assumir a camisa 10 em 2027" (3a3ac485 /noticias/,
// 0b03a733 /exclusivas/). A URL canônica não colapsa o segmento de
// categoria, o url_hash difere e o ON CONFLICT não dispara; o caminho real
// não tinha nenhuma guarda por título (só o dry-run checava
// isDuplicateTitle). A correção é a guarda exata em storeArticle: mesma
// fonte + mesmo title_norm + mesmo published_at => dup_title.
//
// Pool fake em memória (mesmo padrão de test/cluster-ingest.test.ts):
// implementa só as queries que storeArticle/ingestSource usam, com a
// mesma semântica.

import { describe, it, expect, vi } from 'vitest';
import { storeArticle, ingestSource } from '../src/ingest/run.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { urlHash, normalizeTitle } from '../src/ingest/dedup.js';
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

const TITLE = 'Vasco avança por Kaio César e discute empréstimo com o Al-Hilal';
// Instante recente (não a data real de produção, 2026-12-09T12:26:19Z,
// para o teste não envelhecer para além do corte de retenção de 30 dias).
const T0 = new Date(Date.now() - 60 * 60 * 1000);

function makeArticle(url: string, title: string, publishedAt: Date | null): NormalizedArticle {
  return {
    externalId: url.split('/').filter(Boolean).pop() ?? null,
    url,
    urlHash: urlHash(url),
    title,
    excerpt: 'Trecho curto.',
    imageUrl: null,
    publishedAt,
    lang: 'pt-BR',
    raw: {},
  };
}

const URL_NOTICIAS =
  'https://vasconoticias.com.br/noticias/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/';
const URL_EXCLUSIVAS =
  'https://vasconoticias.com.br/exclusivas/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/';

function makeFakePool() {
  const articles: Array<{
    id: string;
    sourceId: string;
    title: string;
    titleNorm: string;
    url: string;
    urlHash: string;
    publishedAt: Date | null;
  }> = [];
  const clusters: Array<{ id: string; rep: string; title: string }> = [];
  const links: Array<{ articleId: string; clusterId: string }> = [];
  let n = 0;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      // Guarda de duplicata por (fonte, título, published_at).
      if (sql.includes('SELECT id FROM articles WHERE source_id')) {
        const hit = articles.some(
          (a) =>
            a.sourceId === String(params?.[0]) &&
            a.titleNorm === String(params?.[1]) &&
            a.publishedAt !== null &&
            params?.[2] instanceof Date &&
            a.publishedAt.getTime() === (params[2] as Date).getTime(),
        );
        return { rows: hit ? [{ id: 'existing' }] : [], rowCount: hit ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO clusters')) {
        const id = `cluster-${++n}`;
        clusters.push({ id, rep: String(params?.[0]), title: String(params?.[1]) });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO article_clusters')) {
        links.push({ articleId: String(params?.[0]), clusterId: String(params?.[1]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO article_categories')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO articles')) {
        const id = `article-${++n}`;
        articles.push({
          id,
          sourceId: String(params?.[0]),
          title: String(params?.[4]),
          titleNorm: String(params?.[9]),
          url: String(params?.[2]),
          urlHash: String(params?.[3]),
          publishedAt: (params?.[7] as Date | null) ?? null,
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (sql.includes('FROM articles a')) {
        const rows = [...articles]
          .filter((a) => a.urlHash !== String(params?.[0]))
          .sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0))
          .slice(0, 500)
          .map((a) => ({
            id: a.id,
            title: a.title,
            published_at: a.publishedAt,
            cluster_id: links.find((l) => l.articleId === a.id)?.clusterId ?? null,
          }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('UPDATE sources')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { pool, articles, clusters, links };
}

function ctxWith(pool: unknown, sourceSlug = 'vasco-noticias') {
  return {
    pool: pool as never,
    categoryIds: new Map([['outros', 'cat-outros']]),
    sourceIds: new Map([[sourceSlug, `src-${sourceSlug}`]]),
    retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    clustering: cfg,
    persons,
  };
}

describe('storeArticle — dedup por (fonte, título, published_at)', () => {
  it('(a) o caso real: /noticias/ e depois /exclusivas/ => dup_title, 1 linha', async () => {
    // As duas URLs canônicas têm url_hash diferente (a categoria faz
    // parte do caminho) — é exatamente por isso que o ON CONFLICT não
    // pegava. A guarda por título+tempo tem que pegar.
    expect(urlHash(URL_NOTICIAS)).not.toBe(urlHash(URL_EXCLUSIVAS));
    const { pool, articles, clusters } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle(URL_NOTICIAS, TITLE, T0));
    expect(first.status).toBe('inserted');
    const second = await storeArticle(ctx, source, makeArticle(URL_EXCLUSIVAS, TITLE, T0));
    expect(second).toEqual({ status: 'dup_title' });
    expect(articles).toHaveLength(1);
    expect(articles[0].url).toBe(URL_NOTICIAS);
    expect(clusters).toHaveLength(1);
  });

  it('(b) mesmo título e fonte, published_at diferente => insere (não é o mesmo post)', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle(URL_NOTICIAS, TITLE, T0));
    expect(first.status).toBe('inserted');
    const otherTime = new Date(T0.getTime() + 5 * 60 * 60 * 1000);
    const second = await storeArticle(ctx, source, makeArticle(URL_EXCLUSIVAS, TITLE, otherTime));
    expect(second.status).toBe('inserted');
    expect(articles).toHaveLength(2);
  });

  it('(c) mesmo título e published_at, fonte diferente => insere (caso de cluster, não dedup)', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const otherSource: SourceConfig = { ...source, slug: 'jogada10', name: 'Jogada10' };
    const ctxOther = {
      ...ctx,
      sourceIds: new Map([
        ['vasco-noticias', 'src-vasco-noticias'],
        ['jogada10', 'src-jogada10'],
      ]),
    };
    const first = await storeArticle(ctx, source, makeArticle(URL_NOTICIAS, TITLE, T0));
    expect(first.status).toBe('inserted');
    const second = await storeArticle(
      ctxOther,
      otherSource,
      makeArticle('https://jogada10.com.br/kaio-cesar-al-hilal/', TITLE, T0),
    );
    expect(second.status).toBe('inserted');
    expect(articles).toHaveLength(2);
  });

  it('(d) published_at NULL pula a guarda (limitação documentada: fica só o url_hash)', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle(URL_NOTICIAS, TITLE, null));
    expect(first.status).toBe('inserted');
    const second = await storeArticle(ctx, source, makeArticle(URL_EXCLUSIVAS, TITLE, null));
    expect(second.status).toBe('inserted');
    expect(articles).toHaveLength(2);
  });

  it('(e) título com acento/caixa diferente mas mesmo normalizado => dup_title', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const first = await storeArticle(ctx, source, makeArticle(URL_NOTICIAS, TITLE, T0));
    expect(first.status).toBe('inserted');
    expect(normalizeTitle(TITLE)).toBe(
      normalizeTitle('VASCO AVANÇA POR KAIO CÉSAR E DISCUTE EMPRÉSTIMO COM O AL-HILAL'),
    );
    const second = await storeArticle(
      ctx,
      source,
      makeArticle(URL_EXCLUSIVAS, 'VASCO AVANÇA POR KAIO CÉSAR E DISCUTE EMPRÉSTIMO COM O AL-HILAL', T0),
    );
    expect(second).toEqual({ status: 'dup_title' });
    expect(articles).toHaveLength(1);
  });
});

const { mockFetchRssFeed } = vi.hoisted(() => {
  // vi.mock é hoistado: o mock precisa existir antes dos imports, por
  // isso os itens vivem aqui (hashes fictícios bastam — a guarda usa
  // título+tempo, não o urlHash; o que importa é que diferem).
  const T0 = new Date(Date.now() - 60 * 60 * 1000);
  const mk = (url: string, urlHash: string) => ({
    externalId: url.split('/').filter(Boolean).pop() ?? null,
    url,
    urlHash,
    title: 'Vasco avança por Kaio César e discute empréstimo com o Al-Hilal',
    excerpt: 'Trecho curto.',
    imageUrl: null,
    publishedAt: T0,
    lang: 'pt-BR',
    raw: {},
  });
  const items = [
    mk(
      'https://vasconoticias.com.br/noticias/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/',
      'a'.repeat(64),
    ),
    mk(
      'https://vasconoticias.com.br/exclusivas/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/',
      'b'.repeat(64),
    ),
  ];
  return { mockFetchRssFeed: async () => ({ items, fetchedAt: new Date() }) };
});

vi.mock('../src/ingest/rss.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ingest/rss.js')>();
  return { ...actual, fetchRssFeed: mockFetchRssFeed };
});

vi.mock('../src/robots.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/robots.js')>();
  return { ...actual, checkFeedAllowed: async () => ({ allowed: true, reason: '' }) };
});

describe('ingestSource — contador duplicatesTitle no caminho real', () => {
  it('(f) feed com as duas variantes => inserted 1, duplicatesTitle 1, duplicatesUrl 0', async () => {
    const { pool, articles } = makeFakePool();
    const ctx = ctxWith(pool);
    const stats = await ingestSource(source, ctx, {
      maxExcerptChars: 280,
      youtubeApiKey: undefined,
      dryRun: false,
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    });
    expect(stats.fetched).toBe(2);
    expect(stats.inserted).toBe(1);
    expect(stats.duplicatesTitle).toBe(1);
    expect(stats.duplicatesUrl).toBe(0);
    expect(articles).toHaveLength(1);
  });
});
