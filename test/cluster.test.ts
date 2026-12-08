import { describe, it, expect } from 'vitest';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import {
  clusterArticles,
  sameFact,
  type ClusterInput,
} from '../src/intelligence/cluster.js';

const intel = loadIntelligenceConfig();
const cfg = intel.clustering;
const persons = intel.relevance.signals.persons;

function art(
  id: string,
  title: string,
  publishedAt: string,
  relevance = 80,
): ClusterInput {
  return { id, title, excerpt: '', publishedAt: new Date(publishedAt), relevance };
}

describe('sameFact', () => {
  it('compra + permanência de Robert Renan é o mesmo fato', () => {
    const a = art('1', 'Vasco anuncia a compra de Robert Renan com contrato até 2030', '2026-12-07T10:00:00Z');
    const b = art('2', 'Robert Renan comemora permanência no Vasco', '2026-12-07T15:00:00Z');
    expect(sameFact(a, b, cfg, persons)).toBe(true);
  });

  it('Andrey Santos em dois fatos diferentes não agrupa', () => {
    // Mesmo nome nas duas, mas fatos distintos (permanência de Renan vs recusa ao Palmeiras).
    const a = art('1', 'Andrey Santos faz pedido a Robert Renan após permanência no Vasco', '2026-12-07T10:00:00Z');
    const b = art('2', 'Andrey Santos revela que recusou o Palmeiras por amor ao Vasco', '2026-12-07T12:00:00Z');
    expect(sameFact(a, b, cfg, persons)).toBe(false);
  });

  it('títulos quase idênticos agrupam por similaridade', () => {
    const a = art('1', 'Vasco monitora Igor Formiga, lateral-direito do Mirassol, para 2027', '2026-12-07T10:00:00Z');
    const b = art('2', 'Vasco monitora Igor Formiga para 2027', '2026-12-07T11:00:00Z');
    expect(sameFact(a, b, cfg, persons)).toBe(true);
  });

  it('fora da janela de tempo não agrupa', () => {
    const a = art('1', 'Vasco anuncia a compra de Robert Renan com contrato até 2030', '2026-12-01T10:00:00Z');
    const b = art('2', 'Robert Renan comemora permanência no Vasco', '2026-12-07T15:00:00Z');
    expect(sameFact(a, b, cfg, persons)).toBe(false);
  });

  it('renovação de dois jogadores diferentes não agrupa', () => {
    const a = art('1', 'Vasco planeja renovar contrato de Puma Rodríguez até 2028', '2026-12-07T10:00:00Z');
    const b = art('2', 'Vasco busca renovação de contrato com Cauan Barros', '2026-12-07T11:00:00Z');
    expect(sameFact(a, b, cfg, persons)).toBe(false);
  });
});

describe('clusterArticles', () => {
  it('4 matérias sobre Robert Renan viram 1 cluster; o resto fica sozinho', () => {
    const articles = [
      art('r1', 'Vasco anuncia a compra de Robert Renan com contrato até 2030', '2026-12-06T10:00:00Z', 95),
      art('r2', 'Robert Renan comemora permanência no Vasco', '2026-12-06T14:00:00Z', 90),
      art('r3', 'Vasco prioriza caso de Cuiabano após compra de Robert Renan', '2026-12-06T18:00:00Z', 85),
      art('r4', 'Andrey Santos faz pedido a Robert Renan após permanência no Vasco', '2026-12-07T09:00:00Z', 88),
      art('x1', 'Corinthians avança em negociação por André com o Napoli', '2026-12-06T12:00:00Z', 0),
    ];
    const groups = clusterArticles(articles, cfg, persons);
    expect(groups).toHaveLength(2);
    const renan = groups.find((g) => g.members.length === 4);
    expect(renan).toBeDefined();
    expect(renan?.representative.id).toBe('r1'); // maior relevância
    expect(renan?.maxRelevance).toBe(95);
  });

  it('representante é o de maior relevância; empate fica com o mais antigo', () => {
    const articles = [
      art('a', 'Vasco monitora Igor Formiga para 2027', '2026-12-07T10:00:00Z', 70),
      art('b', 'Vasco monitora Igor Formiga, lateral do Mirassol', '2026-12-07T09:00:00Z', 70),
    ];
    const groups = clusterArticles(articles, cfg, persons);
    expect(groups).toHaveLength(1);
    expect(groups[0].representative.id).toBe('b');
  });
});
