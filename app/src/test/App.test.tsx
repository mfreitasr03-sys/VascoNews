import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { App } from '../App';

const emptyFeed = { clusters: [], next_cursor: null };

function mockFetch() {
  return vi.fn((url: string) => {
    if (url.includes('/feed')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(emptyFeed) });
    }
    if (url.includes('/videos')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ videos: [], next_cursor: null }),
      });
    }
    if (url.includes('/categories')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ categories: [] }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  });
}

describe('App', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('a home mostra só a foto da torcida e as notícias logo abaixo, sem publicidade e sem aviso', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
    });
    // Sem publicidade na home (Etapa 3.8e): nem selo "Publicidade", nem
    // espaço reservado, nem card do Sócio Gigante.
    expect(screen.queryByText('Publicidade')).not.toBeInTheDocument();
    expect(screen.queryByText('Espaço reservado')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'QUERO SER SÓCIO' }),
    ).not.toBeInTheDocument();
    // Sem aviso (Etapa 3.8e): só o tagline do cabeçalho permanece.
    expect(
      screen.queryByText(/Projeto independente, sem vínculo oficial/),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Portal independente · não oficial')).toBeInTheDocument();
    // Sem botão/portão: o feed já está na home.
    expect(
      screen.queryByRole('button', { name: 'Ver feed completo' }),
    ).not.toBeInTheDocument();
    // A lista (vazia) aparece direto na home, abaixo da foto.
    await waitFor(() => {
      expect(screen.getByText('Nenhuma notícia nesta categoria por enquanto.')).toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'Últimas do Gigante' }),
    ).toBeInTheDocument();
    // Os filtros vivem no menu do hambúrguer, ao lado do título.
    expect(screen.getByRole('button', { name: 'Filtros' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jogo' })).not.toBeInTheDocument();
    // Ordem: a foto abre a home, antes do título do feed.
    const caption = screen.getByText('A torcida no estádio');
    const figure = caption.closest('figure');
    if (!figure) throw new Error('figura da foto não encontrada');
    const title = screen.getByRole('heading', { name: 'Últimas do Gigante' });
    expect(
      figure.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (const label of ['Feed', 'Vídeos', 'Buscar', 'Favoritos', 'Config']) {
      expect(screen.getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
  });

  it('navega para "Vídeos" e "Config" sem aviso em nenhuma aba', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
    });
    // Etapa 3.8e: o aviso saiu de todas as páginas — só o tagline do
    // cabeçalho ("Portal independente · não oficial") permanece.
    expect(
      screen.queryByText(/Projeto independente, sem vínculo oficial/),
    ).not.toBeInTheDocument();
    // Etapa 3.7: a aba "Vídeos" substitui a "Em alta" na barra inferior.
    expect(
      screen.queryByRole('button', { name: /Em alta/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Vídeos/ }));
    await waitFor(() => {
      expect(screen.getByText(/Nenhum vídeo ainda/)).toBeInTheDocument();
    });
    expect(
      screen.queryByText(/Projeto independente, sem vínculo oficial/),
    ).not.toBeInTheDocument();
    // Os filtros dos vídeos também vivem no menu do hambúrguer.
    expect(screen.getByRole('button', { name: 'Filtros' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Vasco TV' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Config/ }));
    expect(screen.getByRole('heading', { name: 'Configurações' })).toBeInTheDocument();
    expect(screen.getByText('Alertas por tema')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Alertas de Jogo/ })).toBeInTheDocument();
    expect(
      screen.queryByText(/Projeto independente, sem vínculo oficial/),
    ).not.toBeInTheDocument();
  });

  it('o tema padrão é escuro', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('a troca de tema vive na aba Config, não no cabeçalho', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
    });
    // Etapa 3.8e: o botão de tema saiu do cabeçalho.
    expect(
      screen.queryByRole('button', { name: /Mudar para modo/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Config/ }));
    expect(screen.getByRole('heading', { name: 'Aparência' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Claro' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: 'Escuro' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('na busca, tocar num resultado abre o detalhe do artigo — sem texto, mostra o fallback', async () => {
    const douglas = {
      id: 'a-douglas',
      title: 'Douglas Ruas estuda rever concessão do Maracanã',
      excerpt: 'Trecho curto da matéria.',
      image_url: null,
      published_at: '2026-12-10T11:21:06.000Z',
      url: 'https://exemplo.com/a-douglas',
      source: { slug: 'vasco-noticias', name: 'Vasco Notícias' },
      category: { slug: 'outros', name: 'Outros' },
    };
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/feed')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(emptyFeed) });
      }
      if (url.includes('/articles/')) {
        // GET /articles/:id — sem full_text (artigo fora do /feed).
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({ ...douglas, full_text: null, original_author: null }),
        });
      }
      if (url.includes('/articles')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ articles: [douglas], next_cursor: null }),
        });
      }
      if (url.includes('/sources')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ sources: [] }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Buscar/ }));
    fireEvent.change(screen.getByLabelText('Buscar notícias'), {
      target: { value: 'Douglas Ruas' },
    });
    await waitFor(
      () => {
        expect(
          screen.getByRole('button', {
            name: 'Douglas Ruas estuda rever concessão do Maracanã',
          }),
        ).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Douglas Ruas estuda rever concessão do Maracanã',
      }),
    );
    // O detalhe do artigo abre com o trecho e o botão de ler a matéria.
    expect(
      screen.getByRole('heading', {
        name: 'Douglas Ruas estuda rever concessão do Maracanã',
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Voltar à busca' }),
    ).toBeInTheDocument();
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

