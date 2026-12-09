import { useState } from 'react';
import { fetchArticle } from '../api';
import { formatFullDate } from '../lib/format';

// Matéria completa (Etapa 3.8): no detalhe do cluster, cada artigo pode ser
// lido na íntegra quando o backend coletou o texto (GET /articles/:id com
// full_text). Sem full_text, fica como antes: trecho + link para a fonte.
// O texto é exibido como veio da fonte, com crédito obrigatório (autor +
// fonte + link) — base art. 46, I, a (Lei 9.610/98). Nada é reescrito aqui.
type State =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'full'; fullText: string; author: string | null }
  | { status: 'unavailable' }
  | { status: 'error'; message: string };

function splitParagraphs(text: string): string[] {
  return text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function ArticleFullText({
  articleId,
  url,
  sourceName,
  publishedAt,
  excerpt,
}: {
  articleId: string;
  url: string;
  sourceName: string;
  publishedAt: string | null;
  excerpt: string | null;
}) {
  const [state, setState] = useState<State>({ status: 'idle' });

  const load = async () => {
    setState({ status: 'loading' });
    try {
      const article = await fetchArticle(articleId);
      const fullText = article.full_text?.trim() ?? '';
      if (fullText) {
        setState({
          status: 'full',
          fullText,
          author: article.original_author?.trim() || null,
        });
      } else {
        setState({ status: 'unavailable' });
      }
    } catch (err) {
      setState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Falha ao carregar',
      });
    }
  };

  const close = () => setState({ status: 'idle' });

  if (state.status === 'full') {
    return (
      <div className="article-full">
        {state.author ? (
          <p className="article-full-byline">Por {state.author}</p>
        ) : null}
        <div className="article-full-body">
          {splitParagraphs(state.fullText).map((p, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <p key={i}>{p}</p>
          ))}
        </div>
        <p className="article-full-source">
          Texto integral de {sourceName}
          {publishedAt ? ` · ${formatFullDate(publishedAt)}` : ''}. Portal
          independente, sem vínculo oficial com o Vasco.
        </p>
        <div className="article-full-actions">
          <a
            className="btn btn-primary"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Ler na fonte original
          </a>
          <button type="button" className="btn btn-ghost" onClick={close}>
            Fechar matéria
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="article-full">
      {excerpt ? <p className="detail-item-excerpt">{excerpt}</p> : null}
      {state.status === 'loading' ? (
        <p className="article-full-note" role="status">
          Carregando matéria…
        </p>
      ) : null}
      {state.status === 'unavailable' ? (
        <p className="article-full-note" role="status">
          Texto completo não disponível para esta matéria.
        </p>
      ) : null}
      {state.status === 'error' ? (
        <p className="article-full-note" role="alert">
          Não foi possível carregar a matéria completa ({state.message}).
        </p>
      ) : null}
      <div className="article-full-actions">
        {state.status === 'idle' || state.status === 'error' ? (
          <button
            type="button"
            className="btn btn-ghost"
            aria-expanded="false"
            onClick={() => void load()}
          >
            {state.status === 'error' ? 'Tentar novamente' : 'Ler matéria completa'}
          </button>
        ) : null}
        <a
          className="btn btn-primary"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          Ler na fonte original
        </a>
      </div>
    </div>
  );
}
