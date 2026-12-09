import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { App } from '../App';

const emptyFeed = { clusters: [], next_cursor: null };

function mockFetch() {
  return vi.fn((url: string) => {
    if (url.includes('/feed')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(emptyFeed) });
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

  it('a home não mostra cards: dois espaços de publicidade, linha discreta e botão do feed', async () => {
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
    expect(screen.getByRole('button', { name: 'Ver feed completo' })).toBeInTheDocument();
    // Sem cards na home: a lista vazia só aparece no feed completo.
    expect(
      screen.queryByText('Nenhuma notícia nesta categoria por enquanto.'),
    ).not.toBeInTheDocument();
    for (const label of ['Feed', 'Em alta', 'Buscar', 'Favoritos', 'Config']) {
      expect(screen.getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
    // Abre o feed completo: a lista (vazia) aparece, intacta.
    fireEvent.click(screen.getByRole('button', { name: 'Ver feed completo' }));
    await waitFor(() => {
      expect(screen.getByText('Nenhuma notícia nesta categoria por enquanto.')).toBeInTheDocument();
    });
  });

  it('navega para "Em alta" e "Config" e o disclaimer continua visível', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Projeto independente, sem vínculo oficial/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Em alta/ }));
    await waitFor(() => {
      expect(screen.getByText('Nada em alta por enquanto.')).toBeInTheDocument();
    });
    expect(screen.getAllByText(/Projeto independente, sem vínculo oficial/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /Config/ }));
    expect(screen.getByRole('heading', { name: 'Configurações' })).toBeInTheDocument();
    expect(screen.getByText('Alertas por tema')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Alertas de Jogo/ })).toBeInTheDocument();
  });

  it('o tema padrão é escuro', async () => {
    vi.stubGlobal('fetch', mockFetch());
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Projeto independente/)).toBeInTheDocument();
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
