import { useState } from 'react';
import type { PublicArticle } from '../types';
import { categoryLabel } from '../types';
import { formatRelative } from '../lib/format';

// Card de artigo avulso (resultados da busca, GET /articles?q=).
// Mesma regra do cluster: só título, trecho curto, miniatura e link.
// Etapa 3.8b: a miniatura e o título abrem o detalhe do artigo (mesmo
// padrão do ClusterCard); o link "Ler na fonte" continua indo para a
// fonte original.
export function ArticleCard({
  article,
  onOpen,
}: {
  article: PublicArticle;
  onOpen: (article: PublicArticle) => void;
}) {
  const [imgBroken, setImgBroken] = useState(false);
  const image = article.image_url && !imgBroken ? article.image_url : null;

  return (
    <article className="card" aria-label={article.title}>
      {image ? (
        <button
          type="button"
          className="card-thumb-btn"
          onClick={() => onOpen(article)}
          aria-label={`Abrir detalhe: ${article.title}`}
        >
          <img
            className="card-thumb"
            src={image}
            alt=""
            loading="lazy"
            onError={() => setImgBroken(true)}
          />
        </button>
      ) : (
        <button
          type="button"
          className="card-thumb-btn"
          onClick={() => onOpen(article)}
          aria-label={`Abrir detalhe: ${article.title}`}
        >
          <div className="card-thumb-fallback" aria-hidden="true">
            <span>{categoryLabel(article.category?.slug)}</span>
          </div>
        </button>
      )}
      <div className="card-body">
        <div className="card-meta">
          <span className="chip chip-category">
            {categoryLabel(article.category?.slug)}
          </span>
          <time dateTime={article.published_at ?? undefined}>
            {formatRelative(article.published_at)}
          </time>
        </div>
        <h2 className="card-title">
          <button type="button" className="card-title-btn" onClick={() => onOpen(article)}>
            {article.title}
          </button>
        </h2>
        {article.excerpt && <p className="card-summary">{article.excerpt}</p>}
        <p className="card-sources">{article.source.name}</p>
        <div className="card-actions">
          <a
            className="btn btn-primary"
            href={article.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Ler na fonte
          </a>
        </div>
      </div>
    </article>
  );
}
