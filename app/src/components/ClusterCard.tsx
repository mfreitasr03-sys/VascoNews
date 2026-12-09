import { useState } from 'react';
import type { ClusterCard } from '../types';
import { categoryLabel } from '../types';
import { formatRelative } from '../lib/format';

interface Props {
  cluster: ClusterCard;
  isFavorite: boolean;
  onToggleFavorite: (cluster: ClusterCard) => void;
  onOpen: (cluster: ClusterCard) => void;
}

export function ClusterCard({ cluster, isFavorite, onToggleFavorite, onOpen }: Props) {
  const [imgBroken, setImgBroken] = useState(false);
  const rep = cluster.representative;
  const image = rep?.image_url && !imgBroken ? rep.image_url : null;
  const otherSources = cluster.sources.length - 1;
  const summary = cluster.summary ?? rep?.excerpt ?? '';

  return (
    <article className="card" aria-label={cluster.title}>
      {image ? (
        <button
          type="button"
          className="card-thumb-btn"
          onClick={() => onOpen(cluster)}
          aria-label={`Abrir detalhe: ${cluster.title}`}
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
          onClick={() => onOpen(cluster)}
          aria-label={`Abrir detalhe: ${cluster.title}`}
        >
          <div className="card-thumb-fallback" aria-hidden="true">
            <span>{categoryLabel(cluster.primary_category)}</span>
          </div>
        </button>
      )}
      <div className="card-body">
        <div className="card-meta">
          <span className="chip chip-category">{categoryLabel(cluster.primary_category)}</span>
          <span
            className="relevance"
            title={`Relevância ${cluster.relevance} de 100 para o Vasco`}
          >
            Relevância {cluster.relevance}
          </span>
          <time dateTime={cluster.published_at ?? undefined}>
            {formatRelative(cluster.published_at)}
          </time>
        </div>
        <h2 className="card-title">
          <button type="button" className="card-title-btn" onClick={() => onOpen(cluster)}>
            {cluster.title}
          </button>
        </h2>
        {summary && <p className="card-summary">{summary}</p>}
        <p className="card-sources">
          {rep ? rep.source.name : cluster.sources[0]?.name ?? 'Fonte desconhecida'}
          {otherSources > 0 && ` + ${otherSources} ${otherSources === 1 ? 'fonte' : 'fontes'}`}
        </p>
        <div className="card-actions">
          {rep?.url && (
            <a
              className="btn btn-primary"
              href={rep.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Ler na fonte
            </a>
          )}
          <button
            type="button"
            className={`btn btn-ghost ${isFavorite ? 'is-fav' : ''}`}
            aria-pressed={isFavorite}
            onClick={() => onToggleFavorite(cluster)}
          >
            {isFavorite ? '★ Favorito' : '☆ Favoritar'}
          </button>
        </div>
      </div>
    </article>
  );
}
