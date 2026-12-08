import { useEffect, useState } from 'react';
import { fetchFeed } from '../api';
import type { ClusterCard } from '../types';
import { loadFeedCache } from '../lib/offline';
import { ClusterCard as Card } from '../components/ClusterCard';
import { SkeletonList } from '../components/Skeleton';
import { Disclaimer } from '../components/Disclaimer';

// "Em alta": os clusters de maior relevância.
// O backend ordena o /feed por data (não há ordenação por relevância na
// API da Etapa 2), então a ordenação é feita no app sobre a janela
// carregada (até 50 clusters mais recentes, top 20 exibidos). Documentado:
// não é um ranking global do banco, e sim dos clusters recentes.
export function sortByRelevance(clusters: ClusterCard[]): ClusterCard[] {
  return [...clusters].sort(
    (a, b) =>
      b.relevance - a.relevance ||
      new Date(b.published_at ?? 0).getTime() - new Date(a.published_at ?? 0).getTime(),
  );
}

interface Props {
  favoriteIds: Set<string>;
  onToggleFavorite: (cluster: ClusterCard) => void;
  onOpen: (cluster: ClusterCard) => void;
}

export function TrendingPage({ favoriteIds, onToggleFavorite, onOpen }: Props) {
  const [clusters, setClusters] = useState<ClusterCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const first = await fetchFeed({ limit: 50 });
        let all = first.clusters;
        if (first.next_cursor && all.length < 50) {
          const second = await fetchFeed({ limit: 50, cursor: first.next_cursor });
          all = [...all, ...second.clusters];
        }
        if (alive) setClusters(sortByRelevance(all).slice(0, 20));
      } catch (err) {
        const cached = await loadFeedCache();
        if (alive && cached && cached.clusters.length > 0) {
          setClusters(sortByRelevance(cached.clusters).slice(0, 20));
        } else if (alive) {
          setError(err instanceof Error ? err.message : 'Falha ao carregar');
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div>
      <Disclaimer />
      <p className="page-note">
        Os 20 clusters mais relevantes entre os recentes — ordenados pela
        relevância para o Vasco.
      </p>
      {loading ? (
        <SkeletonList count={5} />
      ) : error ? (
        <p className="error" role="alert">{error}</p>
      ) : clusters.length === 0 ? (
        <p className="empty">Nada em alta por enquanto.</p>
      ) : (
        <div className="feed-list">
          {clusters.map((c, i) => (
            <div key={c.id} className="trending-row">
              <span className="trending-rank" aria-label={`Posição ${i + 1}`}>
                {i + 1}
              </span>
              <Card
                cluster={c}
                isFavorite={favoriteIds.has(c.id)}
                onToggleFavorite={onToggleFavorite}
                onOpen={onOpen}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
