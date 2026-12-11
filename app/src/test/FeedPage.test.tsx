import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { FeedPage } from '../pages/FeedPage';
import type { ClusterCard } from '../types';

function cluster(id: string, title: string): ClusterCard {
  return {
    id,
    title,
    summary: null,
    relevance: 50,
    primary_category: 'jogo',
    published_at: '2026-12-11T07:00:00.000Z',
    representative: null,
    sources: [{ slug: 'ge', name: 'GE' }],
    articles: [],
  };
}

const A = cluster('a', 'Notícia A');
const B = cluster('b', 'Notícia B');
const N1 = cluster('n1', 'Notícia nova 1');
const N2 = cluster('n2', 'Notícia nova 2');

function page(clusters: ClusterCard[]) {
  return { clusters, next_cursor: null };
}

// Fila de respostas do /feed: cada chamada consome a próxima página;
// esgotada a fila, repete a última.
function mockFetch(pages: unknown[]) {
  let i = 0;
  const fetchMock = vi.fn((url: string) => {
    if (url.includes('/feed')) {
      const body = pages[Math.min(i, pages.length - 1)];
      i += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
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
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function feedCalls(fetchMock: ReturnType<typeof mockFetch>) {
  return fetchMock.mock.calls.filter(([url]) =>
    String(url).includes('/feed'),
  ).length;
}

function setScrollY(y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    value: state,
    configurable: true,
  });
  Object.defineProperty(document, 'hidden', {
    value: state === 'hidden',
    configurable: true,
  });
}

async function flush() {
  await act(async () => {});
}

function renderFeed() {
  return render(
    <FeedPage
      favoriteIds={new Set()}
      onToggleFavorite={() => {}}
      onOpen={() => {}}
    />,
  );
}

describe('FeedPage — atualização automática (3.8f)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility('visible');
    setScrollY(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setVisibility('visible');
    setScrollY(0);
  });

  it('ao voltar para a aba rolado, mostra o aviso sem empurrar a lista; tocar atualiza', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    mockFetch([page([A, B]), page([N1, N2, A, B])]);
    renderFeed();
    await flush();
    expect(screen.getByText('Notícia A')).toBeInTheDocument();

    setScrollY(600);
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    const banner = screen.getByRole('button', {
      name: '2 notícias novas — tocar para atualizar',
    });
    // A lista em tela não mudou: as novas ainda não entraram.
    expect(screen.queryByText('Notícia nova 1')).not.toBeInTheDocument();
    expect(screen.getByText('Notícia A')).toBeInTheDocument();

    fireEvent.click(banner);
    expect(screen.getByText('Notícia nova 1')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /tocar para atualizar/ }),
    ).not.toBeInTheDocument();
    expect(scrollTo).toHaveBeenCalled();
  });

  it('no topo da página, notícia nova entra direto ao voltar para a aba', async () => {
    mockFetch([page([A, B]), page([N1, A, B])]);
    renderFeed();
    await flush();

    setScrollY(0);
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(screen.getByText('Notícia nova 1')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /tocar para atualizar/ }),
    ).not.toBeInTheDocument();
  });

  it('checa notícias novas a cada 5 minutos com a aba visível', async () => {
    const fetchMock = mockFetch([page([A, B]), page([N1, A, B])]);
    renderFeed();
    await flush();
    setScrollY(600);

    await act(async () => {
      vi.advanceTimersByTime(4 * 60 * 1000);
    });
    expect(feedCalls(fetchMock)).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(60 * 1000);
    });
    expect(feedCalls(fetchMock)).toBe(2);
    expect(
      screen.getByRole('button', {
        name: '1 notícia nova — tocar para atualizar',
      }),
    ).toBeInTheDocument();
  });

  it('não faz polling com a aba oculta; ao voltar, checa', async () => {
    const fetchMock = mockFetch([page([A, B]), page([N1, A, B])]);
    renderFeed();
    await flush();
    setScrollY(600);

    setVisibility('hidden');
    await act(async () => {
      vi.advanceTimersByTime(10 * 60 * 1000);
    });
    expect(feedCalls(fetchMock)).toBe(1);

    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(feedCalls(fetchMock)).toBe(2);
    expect(
      screen.getByRole('button', {
        name: '1 notícia nova — tocar para atualizar',
      }),
    ).toBeInTheDocument();
  });

  it('retorno rápido à aba não duplica a requisição', async () => {
    const fetchMock = mockFetch([page([A, B]), page([N1, A, B])]);
    renderFeed();
    await flush();
    expect(feedCalls(fetchMock)).toBe(1);

    // visibilitychange e focus juntos, logo após abrir: nenhuma
    // checagem nova (a lista acabou de ser buscada).
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(feedCalls(fetchMock)).toBe(1);
  });

  it('sem notícia nova ao voltar, nenhum aviso aparece', async () => {
    mockFetch([page([A, B]), page([A, B])]);
    renderFeed();
    await flush();
    setScrollY(600);

    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(
      screen.queryByRole('button', { name: /tocar para atualizar/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Notícia A')).toBeInTheDocument();
  });
});
