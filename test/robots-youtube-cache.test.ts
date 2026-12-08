import { describe, it, expect } from 'vitest';
import { parseRobotsTxt, isPathAllowed } from '../src/robots.js';
import { normalizeYoutubeVideo } from '../src/ingest/youtube.js';
import { Cache } from '../src/cache.js';

describe('robots.txt', () => {
  const body = `
User-agent: *
Disallow: /admin/
Disallow: /busca

User-agent: VascoNewsBot
Disallow: /feed-privado/

User-agent: GPTBot
Disallow: /
`;

  it('parser separa grupos por user-agent', () => {
    const rules = parseRobotsTxt(body);
    expect(rules).toHaveLength(3);
    expect(rules[0].userAgents).toEqual(['*']);
    expect(rules[0].disallows).toEqual(['/admin/', '/busca']);
  });

  it('permite caminho liberado para *', () => {
    const rules = parseRobotsTxt(body);
    expect(isPathAllowed(rules, '/feed/', 'VascoNewsBot')).toBe(true);
    expect(isPathAllowed(rules, '/esporte/rss.xml', 'OutroBot')).toBe(true);
  });

  it('bloqueia caminho sob Disallow', () => {
    const rules = parseRobotsTxt(body);
    expect(isPathAllowed(rules, '/admin/painel', 'VascoNewsBot')).toBe(false);
    expect(isPathAllowed(rules, '/feed-privado/rss.xml', 'VascoNewsBot')).toBe(false);
  });

  it('sem robots (regras vazias) permite tudo', () => {
    expect(isPathAllowed([], '/qualquer/feed.xml', 'VascoNewsBot')).toBe(true);
  });
});

describe('YouTube normalize', () => {
  it('normaliza vídeo como artigo com URL canônica do YouTube', () => {
    const v = normalizeYoutubeVideo(
      'abc123',
      '  Melhores momentos: Vasco 2x0  ',
      'Gols da partida no São Januário. '.repeat(20),
      '2026-12-08T12:00:00Z',
      'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
      280,
    );
    expect(v.url).toBe('https://www.youtube.com/watch?v=abc123');
    expect(v.title).toBe('Melhores momentos: Vasco 2x0');
    expect(v.excerpt.length).toBeLessThanOrEqual(281);
    expect(v.imageUrl).toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');
    expect(v.externalId).toBe('abc123');
  });
});

describe('Cache (fallback em memória)', () => {
  it('set/get funciona sem Redis', async () => {
    const cache = new Cache(undefined);
    expect(cache.backend()).toBe('memory');
    await cache.set('k', 'v', 60);
    expect(await cache.get('k')).toBe('v');
    expect(await cache.get('inexistente')).toBeNull();
    await cache.close();
  });

  it('expira após o TTL', async () => {
    const cache = new Cache(undefined);
    await cache.set('k', 'v', 0.05);
    await new Promise((r) => setTimeout(r, 80));
    expect(await cache.get('k')).toBeNull();
    await cache.close();
  });
});
