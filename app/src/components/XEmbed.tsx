import { useEffect, useRef } from 'react';
import type { XPostRef } from '../types';

// Embed oficial do X (backend PR #47): quando a fonte primária é o X, a
// API devolve x_post { url, has_video } e o front renderiza o
// blockquote.twitter-tweet + widgets.js oficiais. O vídeo toca no player
// do X — nunca baixamos nem hospedamos mídia de terceiros.
//
// O <a> dentro do blockquote é o mecanismo do próprio embed: é dele que
// o widgets.js lê a URL do post e substitui pelo player. Se o script
// for bloqueado (rede/extensão), o link fica como fallback visível.

const X_STATUS_URL = /^https:\/\/(x\.com|twitter\.com)\/[^/]+\/status\/\d+/;

interface Twttr {
  widgets: { load: (el?: HTMLElement) => void };
}

let widgetsPromise: Promise<void> | null = null;

function loadWidgets(): Promise<void> {
  const w = window as { twttr?: Twttr };
  if (w.twttr?.widgets) return Promise.resolve();
  if (!widgetsPromise) {
    widgetsPromise = new Promise<void>((resolve) => {
      const script = document.createElement('script');
      script.src = 'https://platform.twitter.com/widgets.js';
      script.async = true;
      script.charset = 'utf-8';
      script.onload = () => resolve();
      // Bloqueado ou fora do ar: resolve mesmo assim — o link de
      // fallback continua na tela.
      script.onerror = () => resolve();
      document.body.appendChild(script);
    });
  }
  return widgetsPromise;
}

export function XEmbed({ xPost }: { xPost: XPostRef }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const valid = X_STATUS_URL.test(xPost.url);

  useEffect(() => {
    if (!valid) return;
    let alive = true;
    void loadWidgets().then(() => {
      if (!alive) return;
      const w = window as { twttr?: Twttr };
      w.twttr?.widgets.load(ref.current ?? undefined);
    });
    return () => {
      alive = false;
    };
  }, [valid, xPost.url]);

  if (!valid) return null;

  const theme =
    document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';

  return (
    <div className="x-embed" ref={ref}>
      <blockquote className="twitter-tweet" data-dnt="true" data-theme={theme}>
        <a href={xPost.url} target="_blank" rel="noopener noreferrer">
          {xPost.has_video ? 'Ver post com vídeo no X' : 'Ver post no X'}
        </a>
      </blockquote>
    </div>
  );
}
