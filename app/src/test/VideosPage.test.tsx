import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { VideosPage } from '../pages/VideosPage';
import { sampleVideo } from './videos.test';

const emptyVideos = { videos: [], next_cursor: null };
const oneVideo = { videos: [sampleVideo], next_cursor: null };

function mockFetch(body: unknown) {
  return vi.fn((url: string) => {
    if (url.includes('/videos')) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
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

describe('VideosPage', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('mostra estado vazio (nunca erro) quando ainda não há vídeos', async () => {
    vi.stubGlobal('fetch', mockFetch(emptyVideos));
    render(<VideosPage />);
    await waitFor(() => {
      expect(screen.getByText(/Nenhum vídeo ainda/)).toBeInTheDocument();
    });
    // As tags vivem dentro do menu do hambúrguer, não soltas na página.
    for (const label of [
      'Canal do Pedrosa',
      'Vasco TV',
      'Fanático Vascaíno',
      'Mario Coelho Vasco',
    ]) {
      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: /Só ao vivo/ })).not.toBeInTheDocument();
    // Abrir o menu mostra as tags.
    fireEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    for (const label of [
      'Canal do Pedrosa',
      'Vasco TV',
      'Fanático Vascaíno',
      'Mario Coelho Vasco',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: /Só ao vivo/ })).toBeInTheDocument();
  });

  it('lista os vídeos com canal e duração', async () => {
    vi.stubGlobal('fetch', mockFetch(oneVideo));
    render(<VideosPage />);
    await waitFor(() => {
      expect(screen.getByText('Vasco vence clássico nos pênaltis')).toBeInTheDocument();
    });
    expect(screen.getByText('12:34')).toBeInTheDocument();
  });

  it('mostra erro com botão de tentar novamente quando a API falha', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    render(<VideosPage />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Tentar novamente' })).toBeInTheDocument();
  });

  it('ao clicar em Assistir, rola a página até o player', async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      vi.stubGlobal('fetch', mockFetch(oneVideo));
      render(<VideosPage />);
      await waitFor(() => {
        expect(screen.getByText('Vasco vence clássico nos pênaltis')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Assistir' }));
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Fechar player' }),
        ).toBeInTheDocument();
      });
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
