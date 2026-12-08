import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(dir, '..', 'config', 'sources.config.json');

describe('config/sources.config.json', () => {
  it('é JSON válido com 12 a 15 fontes', () => {
    const doc = JSON.parse(readFileSync(configPath, 'utf8')) as {
      sources: Array<Record<string, unknown>>;
    };
    expect(doc.sources.length).toBeGreaterThanOrEqual(12);
    expect(doc.sources.length).toBeLessThanOrEqual(15);
  });

  it('toda fonte tem nome, tipo válido, intervalo e flag ativo', () => {
    const doc = JSON.parse(readFileSync(configPath, 'utf8')) as {
      sources: Array<Record<string, unknown>>;
    };
    const slugs = new Set<string>();
    for (const s of doc.sources) {
      expect(typeof s.slug).toBe('string');
      expect(slugs.has(s.slug as string)).toBe(false);
      slugs.add(s.slug as string);
      expect(typeof s.name).toBe('string');
      expect(['rss', 'youtube']).toContain(s.type);
      expect(typeof s.fetch_interval_minutes).toBe('number');
      expect(typeof s.active).toBe('boolean');
    }
  });

  it('fontes RSS ativas têm feed_url http(s); inativas trazem nota de não verificado', () => {
    const doc = JSON.parse(readFileSync(configPath, 'utf8')) as {
      sources: Array<Record<string, unknown>>;
    };
    for (const s of doc.sources) {
      if (s.type === 'rss' && s.active === true) {
        expect(String(s.feed_url)).toMatch(/^https?:\/\//);
      }
      if (s.active === false) {
        expect(String(s.note ?? '')).toMatch(/não verificado/i);
      }
    }
  });

  it('loadConfig lê o JSON sem valores fixos no código', () => {
    const config = loadConfig();
    expect(config.sources.length).toBeGreaterThanOrEqual(12);
    expect(config.sources.filter((s) => s.active).length).toBeGreaterThanOrEqual(9);
    expect(config.ingestIntervalMinutes).toBe(10);
    expect(config.maxExcerptChars).toBe(280);
  });
});
