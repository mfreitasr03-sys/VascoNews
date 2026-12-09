import { useState } from 'react';
import type { PublicArticle } from '../types';
import { categoryLabel } from '../types';
import { formatRelative } from '../lib/format';

// Card de artigo avulso (resultados da busca, GET /articles?q=).
// Mesma regra do cluster: só título, trecho curto, miniatura e link.
export function ArticleCard({ article }: { article: PublicArticle }) {
  const [imgBroken, setImgBroken] = useState(false);
  const image = article.image_url && !imgBroken ? article.image_url : null;

  return (
    <article className="card" aria-label={article.title}>
      {image ? (
        <a href={article.url} target="_blank" rel="noopener noreferrer" aria-label={`Abrir na fonte: ${article.title}`}>
          <img
            className="card-thumb"
            src={image}
            alt=""
            loading="lazy"
            onError={() => setImgBroken(true)}
          />
        </a>
      ) : (
        <a href={article.url} target="_blank" rel="noopener noreferrer" aria-label={`Abrir na fonte: ${article.title}`}>
          <div className="card-thumb-fallback" aria-hidden="true">
            <span>{categoryLabel(article.category?.slug)}</span>
          </div>
        </a>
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
        <h2 className="card-title">{article.title}</h2>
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
