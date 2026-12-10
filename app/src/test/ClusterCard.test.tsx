import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ClusterCard } from '../components/ClusterCard';
import type { ClusterCard as ClusterCardData } from '../types';

const cluster: ClusterCardData = {
  id: 'c1',
  title: 'Vasco vence e respira no Brasileiro',
  summary: 'Com gol no fim, o Vasco venceu e subiu na tabela.',
  relevance: 100,
  primary_category: 'jogo',
  published_at: '2026-12-08T10:00:00.000Z',
  representative: {
    id: 'a1',
    title: 'Vasco vence e respira no Brasileiro',
    excerpt: 'Com gol no fim, o Vasco venceu e subiu na tabela.',
    image_url: 'https://exemplo.com/thumb.jpg',
    published_at: '2026-12-08T10:00:00.000Z',
    url: 'https://exemplo.com/a1',
    source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
    category: { slug: 'jogo', name: 'Jogo' },
    relevance_score: 100,
  },
  sources: [
    { slug: 'vasco-noticias', name: 'Vasco Notícias' },
    { slug: 'espn-brasil', name: 'ESPN Brasil' },
  ],
  articles: [
    { id: 'a1', title: 'Vasco vence', url: 'https://exemplo.com/a1', published_at: '2026-12-08T10:00:00.000Z', relevance_score: 100, source: { slug: 'vasco-noticias', name: 'Vasco Notícias' } },
    { id: 'a2', title: 'Vasco vence 2', url: 'https://exemplo.com/a2', published_at: '2026-12-08T10:05:00.000Z', relevance_score: 90, source: { slug: 'espn-brasil', name: 'ESPN Brasil' } },
  ],
};

describe('ClusterCard', () => {
  it('exibe título, resumo, relevância, categoria e demais fontes', () => {
    render(
      <ClusterCard cluster={cluster} isFavorite={false} onToggleFavorite={() => {}} onOpen={() => {}} />,
    );
    expect(screen.getByRole('heading', { name: /Vasco vence e respira/ })).toBeInTheDocument();
    expect(screen.getByText('Com gol no fim, o Vasco venceu e subiu na tabela.')).toBeInTheDocument();
    expect(screen.getByText(/Relevância 100/)).toBeInTheDocument();
    expect(screen.getByText('Jogo')).toBeInTheDocument();
    expect(screen.getByText(/Vasco Notícias \+ 1 fonte/)).toBeInTheDocument();
  });

  it('não há link para a fonte original', () => {
    render(
      <ClusterCard cluster={cluster} isFavorite={false} onToggleFavorite={() => {}} onOpen={() => {}} />,
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Ler na fonte')).not.toBeInTheDocument();
  });

  it('sem foto, não renderiza área de imagem — só o texto da chamada', () => {
    const representative = cluster.representative;
    if (!representative) throw new Error('fixture sem representative');
    const noPhoto: ClusterCardData = {
      ...cluster,
      representative: { ...representative, image_url: null },
    };
    render(
      <ClusterCard cluster={noPhoto} isFavorite={false} onToggleFavorite={() => {}} onOpen={() => {}} />,
    );
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.card-thumb-fallback')).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: 'Abrir detalhe: Vasco vence e respira no Brasileiro',
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Vasco vence e respira/ })).toBeInTheDocument();
    expect(screen.getByText('Com gol no fim, o Vasco venceu e subiu na tabela.')).toBeInTheDocument();
  });

  it('a miniatura usa lazy loading', () => {
    render(
      <ClusterCard cluster={cluster} isFavorite={false} onToggleFavorite={() => {}} onOpen={() => {}} />,
    );
    const img = document.querySelector('img');
    expect(img?.getAttribute('loading')).toBe('lazy');
    expect(img?.getAttribute('src')).toBe('https://exemplo.com/thumb.jpg');
  });

  it('o botão de favorito chama o toggle e reflete o estado', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ClusterCard cluster={cluster} isFavorite={false} onToggleFavorite={onToggle} onOpen={() => {}} />,
    );
    const btn = screen.getByRole('button', { name: /Favoritar/ });
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledWith(cluster);

    rerender(
      <ClusterCard cluster={cluster} isFavorite={true} onToggleFavorite={onToggle} onOpen={() => {}} />,
    );
    expect(screen.getByRole('button', { name: /Favorito/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('abrir o detalhe ao clicar no título', () => {
    const onOpen = vi.fn();
    render(
      <ClusterCard cluster={cluster} isFavorite={false} onToggleFavorite={() => {}} onOpen={onOpen} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Vasco vence e respira no Brasileiro' }));
    expect(onOpen).toHaveBeenCalledWith(cluster);
  });
});
