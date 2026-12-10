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

describe('ArticleCard', () => {
  it('tocar no título ou na miniatura abre o detalhe do artigo', () => {
    const onOpen = vi.fn();
    render(<ArticleCard article={article} onOpen={onOpen} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Vasco avança por Kaio César' }),
    );
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(article);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Abrir detalhe: Vasco avança por Kaio César',
      }),
    );
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('o link "Ler na fonte" continua indo para a fonte, sem abrir o detalhe', () => {
    const onOpen = vi.fn();
    render(<ArticleCard article={article} onOpen={onOpen} />);
    const link = screen.getByRole('link', { name: 'Ler na fonte' });
    expect(link).toHaveAttribute('href', 'https://exemplo.com/a1');
    fireEvent.click(link);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
