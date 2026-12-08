// squad.test.ts — PR (A): elenco e alvos de mercado vivem em
// config/squad.json (nunca fixos no código); o loader soma os dois arrays
// em relevance.signals.persons. Os dois falsos negativos conhecidos da
// avaliação (Breno Sales e Kaio César, score 40 < 50 sem o nome na lista)
// passam a pontuar com o nome no título.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { scoreRelevance } from '../src/intelligence/relevance.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const squad = JSON.parse(
  readFileSync(path.join(dir, '..', 'config', 'squad.json'), 'utf8'),
) as { version: number; squad: string[]; market_targets: string[] };
const relevanceRaw = JSON.parse(
  readFileSync(path.join(dir, '..', 'config', 'relevance.json'), 'utf8'),
) as { signals: Record<string, unknown> };

const cfg = loadIntelligenceConfig();

describe('config/squad.json', () => {
  it('tem squad e market_targets, sem duplicatas nem nomes vazios', () => {
    expect(squad.version).toBe(1);
    expect(Array.isArray(squad.squad)).toBe(true);
    expect(Array.isArray(squad.market_targets)).toBe(true);
    const all = [...squad.squad, ...squad.market_targets];
    expect(all.length).toBeGreaterThan(0);
    for (const n of all) {
      expect(typeof n).toBe('string');
      expect(n.trim()).toBe(n);
      expect(n).toBe(n.toLowerCase());
      expect(n.length).toBeGreaterThan(0);
    }
    expect(new Set(all).size).toBe(all.length);
  });

  it('relevance.json não tem mais persons (fonte única é squad.json)', () => {
    expect(relevanceRaw.signals).not.toHaveProperty('persons');
  });

  it('loader soma squad + market_targets em signals.persons', () => {
    expect(cfg.relevance.signals.persons).toEqual([
      ...squad.squad,
      ...squad.market_targets,
    ]);
    expect(cfg.squad.squad).toEqual(squad.squad);
    expect(cfg.squad.market_targets).toEqual(squad.market_targets);
  });

  it('elenco herdado da Etapa 2 está intacto em squad', () => {
    for (const name of [
      'andres gomez',
      'lescano',
      'coutinho',
      'talles magno',
      'pedrinho',
      'admar lopes',
    ]) {
      expect(squad.squad).toContain(name);
    }
  });

  it("'breno sales' está no elenco; 'kaio cesar' e 'amuzu' nos alvos", () => {
    expect(squad.squad).toContain('breno sales');
    expect(squad.market_targets).toContain('kaio cesar');
    expect(squad.market_targets).toContain('amuzu');
    expect(squad.squad).not.toContain('kaio cesar');
  });
});

describe('falsos negativos corrigidos (score 40 → visível)', () => {
  it("'Breno Sales recebe nova proposta do Arsenal' pontua >= 50", () => {
    const r = scoreRelevance(
      {
        title: 'Breno Sales recebe nova proposta do Arsenal de quase R$ 100 milhões',
        excerpt:
          'Após primeira recusa, o Arsenal, da Inglaterra, fez uma nova investida pelo jovem zagueiro do Vasco da Gama.',
        sourceSlug: 'vasco-noticias',
      },
      cfg.relevance,
    );
    expect(r.score).toBeGreaterThanOrEqual(50);
    expect(r.signals).toContain('title:person:breno sales');
  });

  it("'Vale a pena? Veja os números de Kaio César pelo Corinthians' pontua >= 50", () => {
    const r = scoreRelevance(
      {
        title: 'Vale a pena? Veja os números de Kaio César pelo Corinthians',
        excerpt:
          'Vasco da Gama avançou nas tratativas por Kaio César, do Al-Hilal; veja os números do ponta com a camisa do Corinthians.',
        sourceSlug: 'vasco-noticias',
      },
      cfg.relevance,
    );
    expect(r.score).toBeGreaterThanOrEqual(50);
    expect(r.signals).toContain('title:person:kaio cesar');
  });
});
