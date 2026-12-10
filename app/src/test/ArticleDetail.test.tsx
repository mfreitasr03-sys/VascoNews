import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ArticleDetail } from '../components/ArticleDetail';

const article = {
  id: 'a-douglas',
  title: 'Douglas Ruas estuda rever concessão do Maracanã',
  excerpt: 'Trecho curto da matéria.',
  image_url: null,
  published_at: '2026-12-10T11:21:06.000Z',
  url: 'https://exemplo.com/a-douglas',
  source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
  category: { slug: 'outros', name: 'Outros' },
};

const fullDetail = {
  ...article,
  full_text: 'Primeiro parágrafo do texto integral.\n\nSegundo parágrafo do texto integral.',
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

describe('ArticleDetail', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('exibe título, fonte e trecho, com o botão de ler a matéria, sem buscar o texto', () => {
    const fetchMock = mockFetchJson({});
    vi.stubGlobal('fetch', fetchMock);
    render(<ArticleDetail article={article} onClose={() => undefined} />);
    expect(
      screen.getByRole('heading', { name: article.title }),
    ).toBeInTheDocument();
    expect(screen.getByText('Vasco Notícias')).toBeInTheDocument();
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Ler matéria completa' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Voltar à busca' }),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('com full_text, exibe o texto integral e o autor; fechar volta ao trecho', async () => {
    vi.stubGlobal('fetch', mockFetchJson(fullDetail));
    render(<ArticleDetail article={article} onClose={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ler matéria completa' }));
    await waitFor(() => {
      expect(
        screen.getByText('Primeiro parágrafo do texto integral.'),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('Por Altair Alves')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar matéria' }));
    expect(screen.getByText('Trecho curto da matéria.')).toBeInTheDocument();
  });

  it('sem full_text, mantém só o trecho e avisa que o texto completo não está disponível', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchJson({ ...fullDetail, full_text: null, original_author: null }),
    );
    render(<ArticleDetail article={article} onClose={() => undefined} />);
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
});
