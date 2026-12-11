import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { App } from '../App';

const article = {
  id: 'a1',
  title: 'Matéria aberta pelo push',
  excerpt: 'Trecho curto da matéria.',
  image_url: null,
  published_at: '2026-12-11T10:00:00.000Z',
  url: 'https://exemplo.com/a1',
  source: { slug: 'ge', name: 'GE' },
  category: { slug: 'mercado-da-bola', name: 'Mercado da bola' },
};

function mockFetch() {
  return vi.fn((url: string) => {
    if (url.includes('/articles/a1')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(article),
      });
    }
    if (url.includes('/articles/')) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: 'not found' }),
      });
    }
    if (url.includes('/feed')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ clusters: [], next_cursor: null }),
      });
    }
    if (url.includes('/categories')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ categories: [] }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });
  });
}

describe('App — deep link ?artigo= (notificação push)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('abrir com ?artigo=<id> abre o detalhe da matéria e limpa a URL', async () => {
    vi.stubGlobal('fetch', mockFetch());
    window.history.pushState({}, '', '/?artigo=a1');
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'Matéria aberta pelo push' }),
      ).toBeInTheDocument();
    });
    expect(window.location.search).toBe('');
  });

  it('artigo inexistente fica no feed, sem erro na tela', async () => {
    vi.stubGlobal('fetch', mockFetch());
    window.history.pushState({}, '', '/?artigo=nao-existe');
    render(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'Últimas do Gigante' }),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('heading', { name: 'Matéria aberta pelo push' }),
    ).not.toBeInTheDocument();
  });
});
