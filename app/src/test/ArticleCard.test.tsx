import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ArticleCard } from '../components/ArticleCard';

const article = {
  id: 'a1',
  title: 'Vasco avança por Kaio César',
  excerpt: 'Trecho curto da matéria.',
  image_url: null,
  published_at: '2026-12-09T12:26:19.000Z',
  url: 'https://exemplo.com/a1',
  source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
  category: { slug: 'saf', name: 'SAF' },
};

const articleWithImage = { ...article, image_url: 'https://exemplo.com/thumb.jpg' };

describe('ArticleCard', () => {
  it('tocar no título ou na miniatura abre o detalhe do artigo', () => {
    const onOpen = vi.fn();
    render(<ArticleCard article={articleWithImage} onOpen={onOpen} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Vasco avança por Kaio César' }),
    );
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(articleWithImage);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Abrir detalhe: Vasco avança por Kaio César',
      }),
    );
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('sem foto, não renderiza área de imagem — só o texto da chamada', () => {
    const onOpen = vi.fn();
    render(<ArticleCard article={article} onOpen={onOpen} />);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.card-thumb-fallback')).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: 'Abrir detalhe: Vasco avança por Kaio César',
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Vasco avança por Kaio César' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
    expect(screen.getByText('Vasco Notícias')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Vasco avança por Kaio César' }),
    );
    expect(onOpen).toHaveBeenCalledWith(article);
  });

  it('não há link para a fonte original', () => {
    render(<ArticleCard article={articleWithImage} onOpen={() => {}} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Ler na fonte')).not.toBeInTheDocument();
  });
});
