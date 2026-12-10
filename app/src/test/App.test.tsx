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

  it('a home mostra a publicidade e as notícias logo abaixo, sem botão de ver feed', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(
        screen.getByText('Projeto independente, sem vínculo oficial com o Vasco.'),
      ).toBeInTheDocument();
    });
    // Dois selos "Publicidade": Sócio Torcedor + espaço reservado.
    expect(screen.getAllByText('Publicidade')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'QUERO SER SÓCIO' })).toBeInTheDocument();
    expect(screen.getByText('Espaço reservado')).toBeInTheDocument();
    // Sem botão/portão: o feed já está na home.
    expect(
      screen.queryByRole('button', { name: 'Ver feed completo' }),
    ).not.toBeInTheDocument();
    // A lista (vazia) aparece direto na home, abaixo do espaço reservado.
    await waitFor(() => {
      expect(screen.getByText('Nenhuma notícia nesta categoria por enquanto.')).toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'Últimas do Gigante' }),
    ).toBeInTheDocument();
    // Os filtros vivem no menu do hambúrguer, ao lado do título.
    expect(screen.getByRole('button', { name: 'Filtros' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jogo' })).not.toBeInTheDocument();
    // Ordem: o espaço reservado vem antes do título do feed.
    const reserved = screen.getByText('Espaço reservado');
    const title = screen.getByRole('heading', { name: 'Últimas do Gigante' });
    expect(
      reserved.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (const label of ['Feed', 'Vídeos', 'Buscar', 'Favoritos', 'Config']) {
      expect(screen.getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
  });

  it('navega para "Vídeos" e "Config" e o disclaimer continua visível', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(
        screen.getAllByText(/Projeto independente, sem vínculo oficial/).length,
      ).toBeGreaterThan(0);
    });
    // Etapa 3.7: a aba "Vídeos" substitui a "Em alta" na barra inferior.
    expect(
      screen.queryByRole('button', { name: /Em alta/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Vídeos/ }));
    await waitFor(() => {
      expect(screen.getByText(/Nenhum vídeo ainda/)).toBeInTheDocument();
    });
    expect(screen.getAllByText(/Projeto independente, sem vínculo oficial/).length).toBeGreaterThan(0);
    // Os filtros dos vídeos também vivem no menu do hambúrguer.
    expect(screen.getByRole('button', { name: 'Filtros' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Vasco TV' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Config/ }));
    expect(screen.getByRole('heading', { name: 'Configurações' })).toBeInTheDocument();
    expect(screen.getByText('Alertas por tema')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Alertas de Jogo/ })).toBeInTheDocument();
  });

  it('o tema padrão é escuro', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText(/Projeto independente/).length).toBeGreaterThan(0);
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
