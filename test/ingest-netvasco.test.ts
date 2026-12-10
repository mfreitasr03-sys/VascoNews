// ingest-netvasco.test.ts — Netvasco com filtro de Fonte (migration 010).
//
// - Fixture modelada no feed real
//   (https://www.netvasco.com.br/news/rss.xml, verificado ao vivo em
//   2026-12-09): 5 itens — GE (entra), X jornalista (entra, com
//   autor), NETVASCO (descarta), sem marcador (descarta), Jogada10
//   (descarta — fora da allow-list).
// - storeArticle grava primary_source / primary_source_raw (fake pool
//   no padrão de test/cluster-ingest.test.ts).
// - A API exibe só a fonte primária, nunca "Netvasco".

import { describe, it, expect } from 'vitest';
import Parser from 'rss-parser';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRssItem, type NormalizedArticle } from '../src/ingest/rss.js';
import { applyFonteFilter } from '../src/ingest/fonte.js';
import { storeArticle } from '../src/ingest/run.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { loadConfig, type SourceConfig } from '../src/config.js';
import { toPublicArticle, displaySourceOf } from '../src/server.js';

const ALLOW = ['ge', 'x', 'lance', 'uol', 'gazeta'];

const netvasco: SourceConfig = {
  slug: 'netvasco',
  name: 'Netvasco',
  type: 'rss',
  feed_url: 'https://www.netvasco.com.br/news/rss.xml',
  site_url: 'https://www.netvasco.com.br/',
  category: 'outros',
  active: true,
  allowed_fonte: ALLOW,
};

const parser = new Parser({
  customFields: {
    item: [
      ['media:thumbnail', 'mediaThumbnail'],
      ['media:content', 'mediaContent'],
      ['content:encoded', 'contentEncoded'],
      ['dc:creator', 'dcCreator'],
    ],
  },
});

function loadFixtureItems() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const xml = readFileSync(path.join(dir, 'fixtures', 'netvasco-feed-sample.xml'), 'utf8');
  return parser.parseString(xml);
}

describe('Netvasco — filtro de Fonte no pipeline RSS', () => {
  it('fixture: GE e X entram; NETVASCO, sem Fonte e Jogada10 são descartados', async () => {
    const feed = await loadFixtureItems();
    expect(feed.items.length).toBe(5);
    const normalized: NormalizedArticle[] = [];
    for (const item of feed.items) {
      const n = normalizeRssItem(item as never, 280);
      expect(n).not.toBeNull();
      normalized.push(n!);
    }
    const { kept, skippedFonte } = applyFonteFilter(normalized, ALLOW);
    expect(skippedFonte).toBe(3);
    expect(kept).toHaveLength(2);
    const ge = kept.find((a) => a.title.includes('Kaio César e Mosquera'));
    const xj = kept.find((a) => a.title.includes('Breno Sales'));
    expect(ge?.primarySource).toBe('ge');
    expect(ge?.primarySourceRaw).toBe('ge');
    expect(xj?.primarySource).toBe('x');
    expect(xj?.primarySourceRaw).toBe('X do jornalista Gustavo Cunha/Colina 1927');
    // O RSS do Netvasco não traz autor — o jornalista vem da Fonte.
    expect(xj?.author).toBe('Gustavo Cunha');
    expect(ge?.author).toBeNull();
  });

  it('config: Netvasco ativa, 10ª fonte, com a allow-list', () => {
    const config = loadConfig();
    expect(config.sources.filter((s) => s.active).length).toBe(10);
    const nv = config.sources.find((s) => s.slug === 'netvasco');
    expect(nv).toBeDefined();
    expect(nv?.active).toBe(true);
    expect(nv?.feed_url).toBe('https://www.netvasco.com.br/news/rss.xml');
    expect(nv?.allowed_fonte).toEqual(['ge', 'x', 'lance', 'uol', 'gazeta']);
  });
});

describe('storeArticle — grava primary_source / primary_source_raw', () => {
  const intel = loadIntelligenceConfig();

  function makeFakePool() {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    let n = 0;
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        captured.push({ sql, params: params ?? [] });
        if (sql.includes('INSERT INTO clusters')) {
          return { rows: [{ id: `cluster-${++n}` }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO articles')) {
          return { rows: [{ id: `article-${++n}` }], rowCount: 1 };
        }
        if (sql.includes('FROM articles a')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    return { pool, captured };
  }

  it('INSERT leva a chave do veículo e o marcador completo (params $13/$14)', async () => {
    const { pool, captured } = makeFakePool();
    const ctx = {
      pool: pool as never,
      categoryIds: new Map([['outros', 'cat-outros']]),
      sourceIds: new Map([['netvasco', 'src-netvasco']]),
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const article: NormalizedArticle = {
      externalId: 'n398025',
      url: 'https://www.netvasco.com.br/n/398025/vasco-recusa-segunda-proposta-do-arsenal-por-breno-sales',
      urlHash: 'x'.repeat(64),
      title: 'Vasco recusa segunda proposta do Arsenal por Breno Sales',
      excerpt: 'Trecho curto.',
      imageUrl: null,
      publishedAt: new Date('2026-12-09T12:26:00.000Z'),
      lang: 'pt-BR',
      author: 'Gustavo Cunha',
      primarySource: 'x',
      primarySourceRaw: 'X do jornalista Gustavo Cunha/Colina 1927',
      raw: {},
    };
    const res = await storeArticle(ctx, netvasco, article);
    expect(res.status).toBe('inserted');
    const insert = captured.find((c) => c.sql.includes('INSERT INTO articles'));
    expect(insert).toBeDefined();
    expect(insert!.params[11]).toBe('Gustavo Cunha');
    expect(insert!.params[12]).toBe('x');
    expect(insert!.params[13]).toBe('X do jornalista Gustavo Cunha/Colina 1927');
  });

  it('fonte sem filtro grava NULL nas duas colunas', async () => {
    const { pool, captured } = makeFakePool();
    const ctx = {
      pool: pool as never,
      categoryIds: new Map([['outros', 'cat-outros']]),
      sourceIds: new Map([['vasco-noticias', 'src-vasco-noticias']]),
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const article: NormalizedArticle = {
      externalId: 'vn1',
      url: 'https://vasconoticias.com.br/alguma-materia/',
      urlHash: 'y'.repeat(64),
      title: 'Vasco vence o clássico',
      excerpt: 'Trecho curto.',
      imageUrl: null,
      publishedAt: new Date('2026-12-09T12:26:00.000Z'),
      lang: 'pt-BR',
      author: null,
      primarySource: null,
      primarySourceRaw: null,
      raw: {},
    };
    const vn: SourceConfig = {
      slug: 'vasco-noticias',
      name: 'Vasco Notícias',
      type: 'rss',
      feed_url: 'https://vasconoticias.com.br/feed/',
      site_url: 'https://vasconoticias.com.br/',
      category: 'outros',
      active: true,
    };
    const res = await storeArticle(ctx, vn, article);
    expect(res.status).toBe('inserted');
    const insert = captured.find((c) => c.sql.includes('INSERT INTO articles'));
    expect(insert!.params[12]).toBeNull();
    expect(insert!.params[13]).toBeNull();
  });
});

describe('API — exibe só a fonte primária, nunca Netvasco', () => {
  const baseRow = {
    id: 'a1',
    title: 'Vasco recusa segunda proposta do Arsenal por Breno Sales',
    excerpt: 'Trecho curto.',
    image_url: null,
    published_at: '2026-12-09T12:26:00.000Z',
    url: 'https://www.netvasco.com.br/n/398025/vasco-recusa-segunda-proposta-do-arsenal-por-breno-sales',
    source_slug: 'netvasco',
    source_name: 'Netvasco',
    category_slug: 'mercado-da-bola',
    category_name: 'Mercado',
    full_text: null,
    original_author: 'Gustavo Cunha',
    republication_basis: null,
    republicado_integral: false,
  };

  it('artigo do Netvasco: source vira X, com primary_source explícito', () => {
    const row = { ...baseRow, primary_source: 'x', primary_source_raw: 'X do jornalista Gustavo Cunha/Colina 1927' };
    expect(displaySourceOf(row as never)).toEqual({ slug: 'x', name: 'X' });
    const pub = toPublicArticle(row as never);
    expect(pub.source).toEqual({ slug: 'x', name: 'X' });
    expect(pub.primary_source).toBe('X');
    expect(JSON.stringify(pub)).not.toContain('Netvasco');
  });

  it('artigo do Netvasco com GE: source vira GE', () => {
    const row = { ...baseRow, primary_source: 'ge', primary_source_raw: 'ge' };
    const pub = toPublicArticle(row as never);
    expect(pub.source).toEqual({ slug: 'ge', name: 'GE' });
    expect(pub.primary_source).toBe('GE');
  });

  it('artigo de outra fonte: source e resposta inalterados, sem primary_source', () => {
    const row = { ...baseRow, source_slug: 'vasco-noticias', source_name: 'Vasco Notícias' };
    const pub = toPublicArticle(row as never);
    expect(pub.source).toEqual({ slug: 'vasco-noticias', name: 'Vasco Notícias' });
    expect(pub).not.toHaveProperty('primary_source');
  });
});
