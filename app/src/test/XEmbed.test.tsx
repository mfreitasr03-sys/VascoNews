import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { XEmbed } from '../components/XEmbed';
import { ArticleDetail } from '../components/ArticleDetail';
import type { PublicArticle } from '../types';

const X_URL = 'https://x.com/jornalista/status/1234567890';

describe('XEmbed — embed oficial do X', () => {
  afterEach(() => {
    delete (window as { twttr?: unknown }).twttr;
  });

  it('post com vídeo renderiza blockquote oficial e carrega o widgets.js', () => {
    const { container } = render(
      <XEmbed xPost={{ url: X_URL, has_video: true }} />,
    );
    const blockquote = container.querySelector('blockquote.twitter-tweet');
    expect(blockquote).not.toBeNull();
    const link = screen.getByRole('link', { name: /com vídeo no X/ });
    expect(link).toHaveAttribute('href', X_URL);
    const script = document.querySelector(
      'script[src="https://platform.twitter.com/widgets.js"]',
    );
    expect(script).not.toBeNull();
  });

  it('com widgets.js presente, chama twttr.widgets.load no container', async () => {
    const load = vi.fn();
    (window as { twttr?: unknown }).twttr = { widgets: { load } };
    render(<XEmbed xPost={{ url: X_URL, has_video: false }} />);
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: 'Ver post no X' })).toBeInTheDocument();
  });

  it('URL que não é status do X não vira embed', () => {
    const { container } = render(
      <XEmbed xPost={{ url: 'https://exemplo.com/post/1', has_video: true }} />,
    );
    expect(container.querySelector('blockquote.twitter-tweet')).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ArticleDetail — embed do X', () => {
  const base: PublicArticle = {
    id: 'a1',
    title: 'Notícia vinda do X',
    excerpt: 'Trecho curto.',
    image_url: null,
    published_at: '2026-12-11T10:00:00.000Z',
    url: X_URL,
    source: { slug: 'x', name: 'X' },
    category: { slug: 'mercado-da-bola', name: 'Mercado da bola' },
  };

  it('com x_post mostra o embed acima da matéria completa', () => {
    const { container } = render(
      <ArticleDetail
        article={{ ...base, x_post: { url: X_URL, has_video: true } }}
        onClose={() => {}}
      />,
    );
    expect(
      container.querySelector('blockquote.twitter-tweet'),
    ).not.toBeNull();
  });

  it('sem x_post não renderiza embed', () => {
    const { container } = render(
      <ArticleDetail article={base} onClose={() => {}} />,
    );
    expect(container.querySelector('blockquote.twitter-tweet')).toBeNull();
  });
});
