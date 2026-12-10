import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ArticleFullText } from '../components/ArticleFullText';

const props = {
  articleId: 'a1',
  sourceName: 'Vasco Notícias',
  publishedAt: '2026-12-09T12:26:19.000Z',
  excerpt: 'Trecho curto da matéria.',
};

const fullArticle = {
  id: 'a1',
  title: 'Vasco avança por Kaio César',
  excerpt: 'Trecho curto da matéria.',
  image_url: null,
  published_at: '2026-12-09T12:26:19.000Z',
  url: 'https://exemplo.com/a1',
  source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
  category: { slug: 'saf', name: 'SAF' },
  full_text:
    'Primeiro parágrafo do texto integral.\n\nSegundo parágrafo do texto integral.',
  original_author: 'Altair Alves',
  republication_basis: 'excecao_art46',
  republicado_integral: true,
};

function mockFetchJson(body: unknown, ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve(body),
  });
}

describe('ArticleFullText', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('começa com o trecho, sem link para a fonte, sem buscar o texto completo', () => {
    const fetchMock = mockFetchJson({});
    vi.stubGlobal('fetch', fetchMock);
    render(<ArticleFullText {...props} />);
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Ler matéria completa' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Ler na fonte original')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('com full_text, exibe o texto integral, o autor e a fonte; fechar volta ao trecho', async () => {
    vi.stubGlobal('fetch', mockFetchJson(fullArticle));
    render(<ArticleFullText {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ler matéria completa' }));
    await waitFor(() => {
      expect(
        screen.getByText('Primeiro parágrafo do texto integral.'),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText('Segundo parágrafo do texto integral.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Por Altair Alves')).toBeInTheDocument();
    expect(screen.getByText(/Texto integral de Vasco Notícias/)).toBeInTheDocument();
    expect(screen.queryByText('Trecho curto da matéria.')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar matéria' }));
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
  });

  it('sem full_text, mantém só o trecho e avisa que o texto completo não está disponível', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchJson({ ...fullArticle, full_text: null, original_author: null }),
    );
    render(<ArticleFullText {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ler matéria completa' }));
    await waitFor(() => {
      expect(
        screen.getByText('Texto completo não disponível para esta matéria.'),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Ler na fonte original')).not.toBeInTheDocument();
  });

  it('sem autor, exibe o texto sem byline', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchJson({ ...fullArticle, original_author: null }),
    );
    render(<ArticleFullText {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ler matéria completa' }));
    await waitFor(() => {
      expect(
        screen.getByText('Primeiro parágrafo do texto integral.'),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/Por /)).not.toBeInTheDocument();
  });

  it('erro da API mostra aviso e permite tentar de novo', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ error: 'falha' }, false, 500));
    render(<ArticleFullText {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ler matéria completa' }));
    await waitFor(() => {
      expect(
        screen.getByText(/Não foi possível carregar a matéria completa/),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: 'Tentar novamente' }),
    ).toBeInTheDocument();
  });
});
