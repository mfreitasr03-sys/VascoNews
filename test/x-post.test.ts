// x-post.test.ts — vídeo do X na notícia (migration 016).
//
// Caso real (produção, 2026-12-11): artigo e5d965ac, "Vencedora do
// 'Revela Vasco', Maria Fernanda Gondim manda recado para a torcida;
// assista" (Netvasco n/398156, Fonte: X oficial do Vasco). O post
// original tem vídeo
// (x.com/VascodaGama/status/2131176432147783788/video/1), mas a API
// devolvia image_url NULL, nenhum campo de vídeo, e o full_text com
// o resíduo quebrado do embed. O corpo do item RSS traz o embed
// oficial (blockquote.twitter-tweet) — a fixture abaixo é modelada
// nesse item real, como ele vem no feed
// https://www.netvasco.com.br/news/rss.xml.

import { describe, it, expect } from 'vitest';
import Parser from 'rss-parser';
import { extractXPost } from '../src/ingest/x-post.js';
import { normalizeRssItem, type NormalizedArticle } from '../src/ingest/rss.js';
import { applyFonteFilter } from '../src/ingest/fonte.js';
import { storeArticle } from '../src/ingest/run.js';
import { extractArticleText } from '../src/ingest/fulltext.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import type { SourceConfig } from '../src/config.js';
import { toPublicArticle } from '../src/server.js';

const ALLOW = ['ge', 'x', 'lance', 'uol', 'gazeta'];

const REAL_VIDEO_BODY =
  'Vasco da Gama @VascodaGama<BR><BR>Maria Fernanda, vencedora do Revela Vasco, ' +
  'manda o primeiro recado para a torcida vascaína como repórter da VascoTV. ' +
  'Ela foi eleita com 76,9% dos votos 💢<BR><BR>#VascoDaGama<BR><BR>' +
  '<blockquote class="twitter-tweet"><p lang="pt" dir="ltr">Maria Fernanda, ' +
  'vencedora do Revela Vasco, manda o primeiro recado para a torcida vascaína ' +
  'como repórter da VascoTV. Ela foi eleita com 76,9% dos votos 💢' +
  '<a href="https://twitter.com/hashtag/VascoDaGama?src=hash&amp;ref_src=twsrc%5Etfw">#VascoDaGama</a> ' +
  '<a href="https://x.com/VascodaGama/status/2131176432147783788/video/1">pic.twitter.com/6Yl4r1hZpP</a></p>' +
  '&mdash; Vasco da Gama (@VascodaGama) ' +
  '<a href="https://x.com/VascodaGama/status/2131176432147783788?ref_src=twsrc%5Etfw">December 10, 2026</a>' +
  '</blockquote> <script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script>' +
  '<BR><BR>Fonte: X oficial do Vasco';

describe('extractXPost', () => {
  it('(a) caso real: post com vídeo → URL canônica + hasVideo', () => {
    expect(extractXPost(REAL_VIDEO_BODY)).toEqual({
      url: 'https://x.com/VascodaGama/status/2131176432147783788',
      handle: 'VascodaGama',
      statusId: '2131176432147783788',
      hasVideo: true,
    });
  });

  it('(b) post com foto: referência sem vídeo', () => {
    const body =
      '<blockquote class="twitter-tweet"><p>Foto do treino ' +
      '<a href="https://x.com/vascobase/status/111222333/photo/1">pic.twitter.com/abc</a></p>' +
      '&mdash; Vasco Base (@vascobase) ' +
      '<a href="https://x.com/vascobase/status/111222333?ref_src=twsrc%5Etfw">December 10, 2026</a></blockquote>' +
      '<BR><BR>Fonte: X oficial Vasco Base';
    expect(extractXPost(body)).toEqual({
      url: 'https://x.com/vascobase/status/111222333',
      handle: 'vascobase',
      statusId: '111222333',
      hasVideo: false,
    });
  });

  it('(c) post só de texto (twitter.com + ref_src): canonicaliza para x.com', () => {
    const body =
      'Venê Casagrande @venecasagrande<BR>O Vasco avançou.' +
      '<BR><BR>Fonte: X do jornalista Venê Casagrande/SBT ' +
      '<a href="https://twitter.com/venecasagrande/status/999888777?ref_src=twsrc%5Etfw">December 10, 2026</a>';
    expect(extractXPost(body)?.url).toBe('https://x.com/venecasagrande/status/999888777');
    expect(extractXPost(body)?.hasVideo).toBe(false);
  });

  it('(d) dois posts: o com vídeo vence; sem vídeo, vale o último', () => {
    const doisSemVideo =
      '<a href="https://x.com/primeiro/status/100">a</a> texto ' +
      '<a href="https://x.com/segundo/status/200">b</a>';
    expect(extractXPost(doisSemVideo)?.statusId).toBe('200');
    const comVideoNoPrimeiro =
      '<a href="https://x.com/primeiro/status/100/video/1">pic.twitter.com/x</a> texto ' +
      '<a href="https://x.com/segundo/status/200">b</a>';
    const ref = extractXPost(comVideoNoPrimeiro);
    expect(ref?.statusId).toBe('100');
    expect(ref?.hasVideo).toBe(true);
  });

  it('(e) sem link de status → NULL (hashtag/perfil não são post)', () => {
    expect(extractXPost('Texto <a href="https://twitter.com/hashtag/Vasco">#Vasco</a>')).toBeNull();
    expect(extractXPost('Siga https://x.com/VascodaGama no X. Fonte: X oficial do Vasco')).toBeNull();
    expect(extractXPost('')).toBeNull();
  });
});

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

// Feed modelado no item real n/398156 (2026-12-11) + um item GE que
// cita link de vídeo do X (não pode extrair: a mídia é da fonte
// primária, link citado não é o post da matéria).
const FEED_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0"><channel>
<title>NETVASCO - Últimas Notícias</title>
<link>https://www.netvasco.com.br/</link>
<description>Site de clube número 1 do Brasil</description>
<language>pt-br</language>
<item>
<pubDate>Fri, 11 Dec 2026 04:28:00 -0300</pubDate>
<title>Vencedora do 'Revela Vasco', Maria Fernanda Gondim manda recado para a torcida; assista</title>
<link>https://www.netvasco.com.br/n/398156/vencedora-do-revela-vasco-maria-fernanda-gondim-manda-recado-para-a-torcida-assista</link>
<guid>https://www.netvasco.com.br/n/398156/vencedora-do-revela-vasco-maria-fernanda-gondim-manda-recado-para-a-torcida-assista</guid>
<description><![CDATA[${REAL_VIDEO_BODY}]]></description>
</item>
<item>
<pubDate>Fri, 11 Dec 2026 03:00:00 -0300</pubDate>
<title>Matéria do GE que cita vídeo postado no X</title>
<link>https://www.netvasco.com.br/n/398150/materia-do-ge</link>
<guid>https://www.netvasco.com.br/n/398150/materia-do-ge</guid>
<description><![CDATA[Texto da matéria do GE com vídeo citado: <a href="https://x.com/VascodaGama/status/555444333/video/1">pic.twitter.com/xyz</a><BR><BR>Fonte: ge]]></description>
</item>
</channel></rss>`;

describe('pipeline RSS → filtro de Fonte → referência do post', () => {
  it('(f) item X com vídeo entra com xPostUrl + xHasVideo; GE não extrai', async () => {
    const feed = await parser.parseString(FEED_XML);
    const normalized: NormalizedArticle[] = [];
    for (const item of feed.items) {
      const n = normalizeRssItem(item as never, 280);
      expect(n).not.toBeNull();
      normalized.push(n!);
    }
    const { kept, skippedFonte } = applyFonteFilter(normalized, ALLOW);
    expect(skippedFonte).toBe(0);
    expect(kept).toHaveLength(2);
    const x = kept.find((a) => a.primarySource === 'x');
    expect(x?.primarySourceRaw).toBe('X oficial do Vasco');
    expect(x?.xPostUrl).toBe('https://x.com/VascodaGama/status/2131176432147783788');
    expect(x?.xHasVideo).toBe(true);
    const ge = kept.find((a) => a.primarySource === 'ge');
    expect(ge?.xPostUrl ?? null).toBeNull();
    expect(ge?.xHasVideo ?? false).toBe(false);
  });
});

describe('storeArticle — grava x_post_url / x_has_video', () => {
  const intel = loadIntelligenceConfig();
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

  it('(g) INSERT leva a referência do post (params $15/$16)', async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    let n = 0;
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        captured.push({ sql, params: params ?? [] });
        if (sql.includes('INSERT INTO clusters')) return { rows: [{ id: `cluster-${++n}` }], rowCount: 1 };
        if (sql.includes('INSERT INTO articles')) return { rows: [{ id: `article-${++n}` }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    };
    const ctx = {
      pool: pool as never,
      categoryIds: new Map([['outros', 'cat-outros']]),
      sourceIds: new Map([['netvasco', 'src-netvasco']]),
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const article: NormalizedArticle = {
      externalId: 'n398156',
      url: 'https://www.netvasco.com.br/n/398156/vencedora-do-revela-vasco-maria-fernanda-gondim-manda-recado-para-a-torcida-assista',
      urlHash: 'z'.repeat(64),
      title: "Vencedora do 'Revela Vasco', Maria Fernanda Gondim manda recado para a torcida; assista",
      excerpt: 'Trecho curto.',
      imageUrl: null,
      publishedAt: new Date('2026-12-11T07:28:00.000Z'),
      lang: 'pt-BR',
      author: null,
      primarySource: 'x',
      primarySourceRaw: 'X oficial do Vasco',
      xPostUrl: 'https://x.com/VascodaGama/status/2131176432147783788',
      xHasVideo: true,
      raw: {},
    };
    const res = await storeArticle(ctx, netvasco, article);
    expect(res.status).toBe('inserted');
    const insert = captured.find((c) => c.sql.includes('INSERT INTO articles'));
    expect(insert).toBeDefined();
    expect(insert!.sql).toContain('x_post_url');
    expect(insert!.params[14]).toBe('https://x.com/VascodaGama/status/2131176432147783788');
    expect(insert!.params[15]).toBe(true);
  });
});

describe('API — contrato x_post para o front', () => {
  const baseRow = {
    id: 'e5d965ac-1ed6-4ebc-9c78-a566eb3d5c75',
    title: "Vencedora do 'Revela Vasco', Maria Fernanda Gondim manda recado para a torcida; assista",
    excerpt: 'Trecho curto.',
    image_url: null,
    published_at: '2026-12-11T07:28:00.000Z',
    url: 'https://www.netvasco.com.br/n/398156/vencedora-do-revela-vasco-maria-fernanda-gondim-manda-recado-para-a-torcida-assista',
    source_slug: 'netvasco',
    source_name: 'Netvasco',
    category_slug: 'bastidores',
    category_name: 'Bastidores',
    full_text: null,
    original_author: null,
    republication_basis: null,
    republicado_integral: false,
    primary_source: 'x',
    primary_source_raw: 'X oficial do Vasco',
  };

  it('(h) com referência: x_post { url, has_video }; fonte continua só X', () => {
    const row = {
      ...baseRow,
      x_post_url: 'https://x.com/VascodaGama/status/2131176432147783788',
      x_has_video: true,
    };
    const pub = toPublicArticle(row as never);
    expect(pub.source).toEqual({ slug: 'x', name: 'X' });
    expect(pub.x_post).toEqual({
      url: 'https://x.com/VascodaGama/status/2131176432147783788',
      has_video: true,
    });
    expect(JSON.stringify(pub)).not.toContain('Netvasco');
  });

  it('(i) sem referência: a chave x_post nem aparece', () => {
    const pub = toPublicArticle({ ...baseRow, x_post_url: null, x_has_video: false } as never);
    expect(pub).not.toHaveProperty('x_post');
  });
});

describe('full_text — resíduo do embed do X é removido', () => {
  it('(j) extractArticleText limpa o .../video/1">pic.twitter.com/...', () => {
    const paragraph =
      'Maria Fernanda, vencedora do Revela Vasco, manda o primeiro recado para a ' +
      'torcida vascaína como repórter da VascoTV. Ela foi eleita com 76,9% dos votos ' +
      'e assume a função já na próxima partida do Gigante da Colina em São Januário, ' +
      'com cobertura completa dos bastidores do elenco profissional durante a semana.';
    const html =
      `<html><head><title>Recado</title></head><body><article>` +
      `<h1>Vencedora do Revela Vasco manda recado; assista</h1>` +
      `<p>${paragraph}</p><p>${paragraph}</p>` +
      `<blockquote class="twitter-tweet"><p>${paragraph} ` +
      `<a href="https://x.com/VascodaGama/status/2131176432147783788/video/1">pic.twitter.com/6Yl4r1hZpP</a></p>` +
      `&mdash; Vasco da Gama (@VascodaGama) ` +
      `<a href="https://x.com/VascodaGama/status/2131176432147783788?ref_src=twsrc%5Etfw">December 10, 2026</a></blockquote>` +
      `<p>Fonte: X oficial do Vasco</p></article></body></html>`;
    const extracted = extractArticleText(
      html,
      'https://www.netvasco.com.br/n/398156/vencedora-do-revela-vasco',
    );
    expect(extracted).not.toBeNull();
    expect(extracted!.text).not.toContain('pic.twitter.com');
    expect(extracted!.text).not.toContain('/video/1">');
    expect(extracted!.text).toContain('Maria Fernanda');
  });
});
