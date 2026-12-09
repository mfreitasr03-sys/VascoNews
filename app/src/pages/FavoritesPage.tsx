import { useState } from 'react';
import {
  loadFavorites,
  removeFavorite,
  type FavoriteCluster,
} from '../lib/storage';
import { categoryLabel } from '../types';
import { formatRelative } from '../lib/format';
import { Disclaimer } from '../components/Disclaimer';

// Favoritos: só localStorage nesta etapa (ver lib/storage.ts).
// A sincronização com a tabela `favorites` do backend depende de auth,
// que ainda não existe — o retrato salvo aqui já carrega o id do cluster
// para a sincronização futura.
export function FavoritesPage() {
  const [favorites, setFavorites] = useState<FavoriteCluster[]>(() => loadFavorites());

  return (
    <div>
      <Disclaimer />
      <p className="page-note">
        Salvos neste aparelho. Quando houver conta, os favoritos passam a
        sincronizar com o servidor.
      </p>
      {favorites.length === 0 ? (
        <p className="empty">
          Nenhum favorito ainda. Toque em “☆ Favoritar” num card do feed para
          guardar aqui.
        </p>
      ) : (
        <div className="feed-list">
          {favorites.map((f) => (
            <article key={f.id} className="card" aria-label={f.title}>
              <div className="card-thumb-fallback" aria-hidden="true">
                <span>{categoryLabel(f.category)}</span>
              </div>
              <div className="card-body">
                <div className="card-meta">
                  <span className="chip chip-category">{categoryLabel(f.category)}</span>
                  <span className="relevance">Relevância {f.relevance}</span>
                  <time dateTime={f.publishedAt ?? undefined}>
                    {formatRelative(f.publishedAt)}
                  </time>
                </div>
                <h2 className="card-title">{f.title}</h2>
                {f.summary && <p className="card-summary">{f.summary}</p>}
                <p className="card-sources">{f.sourceName}</p>
                <div className="card-actions">
                  {f.url && (
                    <a
                      className="btn btn-primary"
                      href={f.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Ler na fonte
                    </a>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    aria-label={`Remover dos favoritos: ${f.title}`}
                    onClick={() => {
                      removeFavorite(f.id);
                      setFavorites(loadFavorites());
                    }}
                  >
                    Remover
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
