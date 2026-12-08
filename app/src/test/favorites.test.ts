import { describe, expect, it, beforeEach } from 'vitest';
import {
  favoriteFromCluster,
  isFavorite,
  loadFavorites,
  removeFavorite,
  toggleFavorite,
} from '../lib/storage';
import type { ClusterCard } from '../types';

const cluster: ClusterCard = {
  id: 'c1',
  title: 'Vasco anuncia reforço',
  summary: 'Resumo.',
  relevance: 95,
  primary_category: 'mercado-da-bola',
  published_at: '2026-12-08T09:00:00.000Z',
  representative: {
    id: 'a1',
    title: 'Vasco anuncia reforço',
    excerpt: 'Resumo.',
    image_url: null,
    published_at: '2026-12-08T09:00:00.000Z',
    url: 'https://exemplo.com/a1',
    source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
    category: { slug: 'mercado-da-bola', name: 'Mercado da bola' },
    relevance_score: 95,
  },
  sources: [{ slug: 'vasco-noticias', name: 'Vasco Notícias' }],
  articles: [{ id: 'a1', title: 'Vasco anuncia reforço', url: 'https://exemplo.com/a1', published_at: '2026-12-08T09:00:00.000Z', relevance_score: 95, source: { slug: 'vasco-noticias', name: 'Vasco Notícias' } }],
};

describe('favoritos (localStorage)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('começa vazio', () => {
    expect(loadFavorites()).toEqual([]);
    expect(isFavorite('c1')).toBe(false);
  });

  it('toggle adiciona com retrato do cluster e remove em seguida', () => {
    expect(toggleFavorite(cluster)).toBe(true);
    expect(isFavorite('c1')).toBe(true);
    const [fav] = loadFavorites();
    expect(fav?.title).toBe('Vasco anuncia reforço');
    expect(fav?.url).toBe('https://exemplo.com/a1');
    expect(fav?.sourceName).toBe('Vasco Notícias');
    expect(fav?.relevance).toBe(95);
    expect(fav?.category).toBe('mercado-da-bola');

    expect(toggleFavorite(cluster)).toBe(false);
    expect(loadFavorites()).toEqual([]);
  });

  it('não duplica o mesmo cluster', () => {
    toggleFavorite(cluster);
    // Segundo toggle removeria; então re-adiciona e verifica unicidade via
    // favoriteFromCluster + removeFavorite.
    toggleFavorite(cluster);
    toggleFavorite(cluster);
    expect(loadFavorites()).toHaveLength(1);
  });

  it('removeFavorite apaga só o id pedido', () => {
    const other = { ...cluster, id: 'c2', title: 'Outro' };
    toggleFavorite(cluster);
    toggleFavorite(other);
    removeFavorite('c1');
    expect(loadFavorites().map((f) => f.id)).toEqual(['c2']);
  });

  it('favoriteFromCluster usa o artigo do cluster quando não há representante', () => {
    const noRep = { ...cluster, representative: null };
    const fav = favoriteFromCluster(noRep);
    expect(fav.url).toBe('https://exemplo.com/a1');
    expect(fav.sourceName).toBe('Vasco Notícias');
  });
});
