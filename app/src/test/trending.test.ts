import { describe, expect, it } from 'vitest';
import { sortByRelevance } from '../pages/TrendingPage';
import type { ClusterCard } from '../types';

function cluster(id: string, relevance: number, publishedAt: string): ClusterCard {
  return {
    id,
    title: id,
    summary: null,
    relevance,
    primary_category: 'jogo',
    published_at: publishedAt,
    representative: null,
    sources: [],
    articles: [],
  };
}

describe('sortByRelevance (Em alta)', () => {
  it('ordena por relevância desc', () => {
    const list = [
      cluster('a', 70, '2026-12-08T10:00:00.000Z'),
      cluster('b', 100, '2026-12-08T09:00:00.000Z'),
      cluster('c', 85, '2026-12-08T11:00:00.000Z'),
    ];
    expect(sortByRelevance(list).map((c) => c.id)).toEqual(['b', 'c', 'a']);
  });

  it('desempata por data mais recente', () => {
    const list = [
      cluster('a', 90, '2026-12-08T09:00:00.000Z'),
      cluster('b', 90, '2026-12-08T11:00:00.000Z'),
    ];
    expect(sortByRelevance(list).map((c) => c.id)).toEqual(['b', 'a']);
  });

  it('não muta a lista original', () => {
    const list = [cluster('a', 70, '2026-12-08T10:00:00.000Z'), cluster('b', 100, '2026-12-08T09:00:00.000Z')];
    sortByRelevance(list);
    expect(list[0]?.id).toBe('a');
  });
});
