import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'rss-parser';
import { normalizeRssItem, stripHtml, truncateExcerpt } from '../src/ingest/rss.js';

const parser = new Parser({
  customFields: {
    item: [
      ['media:thumbnail', 'mediaThumbnail'],
      ['media:content', 'mediaContent'],
      ['content:encoded', 'contentEncoded'],
    ],
  },
});

async function loadFixture() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const xml = readFileSync(path.join(dir, 'fixtures', 'rss-sample.xml'), 'utf8');
  return parser.parseString(xml);
}

describe('stripHtml / truncateExcerpt', () => {
  it('remove tags e entidades HTML', () => {
    expect(stripHtml('<p>O <strong>Vasco</strong> venceu &amp; respirou.</p>')).toBe(
      'O Vasco venceu & respirou.',
    );
  });

  it('trunca em 280 chars sem cortar palavra no meio (quando possível)', () => {
    const long = 'palavra '.repeat(60);
    const out = truncateExcerpt(long, 280);
    expect(out.length).toBeLessThanOrEqual(281);
    expect(out.endsWith('…')).toBe(true);
  });

  it('não trunca texto curto', () => {
    expect(truncateExcerpt('Texto curto.', 280)).toBe('Texto curto.');
  });
});

describe('normalizeRssItem (fixture local, sem rede)', () => {
  it('normaliza os 3 itens válidos e descarta o sem título', async () => {
    const feed = await loadFixture();
    const items = feed.items
      .map((i) => normalizeRssItem(i as never, 280))
      .filter((x): x is NonNullable<typeof x> => x !== null);
    expect(items).toHaveLength(3);
  });

  it('limpa HTML do excerpt e limita a 280 chars', async () => {
    const feed = await loadFixture();
    const first = normalizeRssItem(feed.items[0] as never, 280)!;
    expect(first.excerpt).not.toContain('<');
    expect(first.excerpt).toContain('Vasco venceu o clássico por 2 a 0');
    expect(first.excerpt.length).toBeLessThanOrEqual(280);
  });

  it('URL canônica sem utm_* e hash sha256 estável', async () => {
    const feed = await loadFixture();
    const first = normalizeRssItem(feed.items[0] as never, 280)!;
    expect(first.url).toBe('https://vasconoticias.com.br/vasco-vence-classico/');
    expect(first.urlHash).toMatch(/^[0-9a-f]{64}$/);
    const third = normalizeRssItem(feed.items[2] as never, 280)!;
    expect(third.url).toBe('https://vasconoticias.com.br/base-sub20-estreia/');
  });

  it('extrai imagem de enclosure e de media:thumbnail', async () => {
    const feed = await loadFixture();
    const first = normalizeRssItem(feed.items[0] as never, 280)!;
    expect(first.imageUrl).toBe('https://vasconoticias.com.br/img/classico.jpg');
    const third = normalizeRssItem(feed.items[2] as never, 280)!;
    expect(third.imageUrl).toBe('https://vasconoticias.com.br/img/base.jpg');
  });

  it('parseia published_at', async () => {
    const feed = await loadFixture();
    const first = normalizeRssItem(feed.items[0] as never, 280)!;
    expect(first.publishedAt?.toISOString()).toBe('2026-12-08T13:00:00.000Z');
  });

  it('descricao literal "null"/"undefined" do feed vira excerpt vazio', () => {
    // A ESPN publica `<description><![CDATA[null]]></description>` quando não
    // há resumo — observado de verdade em 2026-12-08 (24 artigos com
    // excerpt "null" na ingestão #1 da Etapa 1.5).
    for (const desc of ['null', 'Null', '  null  ', 'undefined']) {
      const item = normalizeRssItem(
        { link: 'https://www.espn.com.br/x/', title: 'Titulo', contentSnippet: desc } as never,
        280,
      )!;
      expect(item.excerpt).toBe('');
    }
  });
});
