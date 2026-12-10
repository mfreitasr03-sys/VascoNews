import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCategories, fetchFeed } from '../api';
import type { CategoryInfo, ClusterCard } from '../types';
import { categoryLabel } from '../types';
import { loadFeedCache, saveFeedCache } from '../lib/offline';
import { ClusterCard as Card } from '../components/ClusterCard';
import { SkeletonList } from '../components/Skeleton';
import { Disclaimer } from '../components/Disclaimer';
import { FilterMenu } from '../components/FilterMenu';

const FALLBACK_CATEGORIES: CategoryInfo[] = [
  { slug: 'jogo', name: 'Jogo' },
  { slug: 'mercado-da-bola', name: 'Mercado da bola' },
  { slug: 'base', name: 'Base' },
  { slug: 'saf', name: 'SAF' },
  { slug: 'bastidores', name: 'Bastidores' },
  { slug: 'torcida', name: 'Torcida' },
];

interface Props {
  favoriteIds: Set<string>;
  onToggleFavorite: (cluster: ClusterCard) => void;
  onOpen: (cluster: ClusterCard) => void;
}

export function FeedPage({ favoriteIds, onToggleFavorite, onOpen }: Props) {
  const [categories, setCategories] = useState<CategoryInfo[]>(FALLBACK_CATEGORIES);
  const [category, setCategory] = useState<string | null>(null);
  const [clusters, setClusters] = useState<ClusterCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const touchStartY = useRef<number | null>(null);
  const pullDistance = useRef(0);

  const load = useCallback(
    async (opts: { reset: boolean; cat: string | null }) => {
      if (opts.reset) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      try {
        const page = await fetchFeed({
          category: opts.cat ?? undefined,
          limit: 20,
        });
        setClusters(page.clusters);
        setCursor(page.next_cursor);
        setOffline(false);
        if (!opts.cat) void saveFeedCache(page.clusters, null);
      } catch (err) {
        const cached = await loadFeedCache();
        if (cached && cached.clusters.length > 0 && !opts.cat) {
          setClusters(cached.clusters);
          setCursor(null);
          setOffline(true);
        } else {
          setError(err instanceof Error ? err.message : 'Falha ao carregar o feed');
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
        setRefreshing(false);
      }
    },
    [],
  );

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || loading) return;
    setLoadingMore(true);
    try {
      const page = await fetchFeed({ category: category ?? undefined, cursor, limit: 20 });
      setClusters((prev) => [...prev, ...page.clusters]);
      setCursor(page.next_cursor);
    } catch {
      // Falha ao paginar: mantém o que já foi carregado; o usuário pode
      // tentar de novo rolando (o sentinel dispara novamente).
      setLoadingMore(false);
      return;
    }
    setLoadingMore(false);
  }, [cursor, loadingMore, loading, category]);

  useEffect(() => {
    void load({ reset: true, cat: category });
  }, [category, load]);

  useEffect(() => {
    void fetchCategories()
      .then((cats) => {
        if (cats.length > 0) setCategories(cats);
      })
      .catch(() => {
        // Sem categorias da API, segue com a lista fixa (mesma taxonomia).
      });
  }, []);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore]);

  // Pull-to-refresh simples: com o feed no topo, puxar para baixo recarrega.
  const onTouchStart = (e: React.TouchEvent) => {
    if (window.scrollY === 0) touchStartY.current = e.touches[0]?.clientY ?? null;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (touchStartY.current === null) return;
    pullDistance.current = (e.touches[0]?.clientY ?? 0) - touchStartY.current;
  };
  const onTouchEnd = () => {
    if (pullDistance.current > 80 && !loading) {
      setRefreshing(true);
      void load({ reset: true, cat: category });
    }
    touchStartY.current = null;
    pullDistance.current = 0;
  };

  return (
    <div
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
    >
      <div className="section-header">
        <h2 className="feed-title">
          Últimas do <span className="feed-title-accent">Gigante</span>
        </h2>
        <FilterMenu
          label="Filtros"
          activeLabel={category === null ? 'Todas' : categoryLabel(category)}
        >
          <p className="filter-menu-group-label">Categoria</p>
          <div className="filters" role="group" aria-label="Filtrar por categoria">
            <button
              type="button"
              className={`chip chip-filter ${category === null ? 'active' : ''}`}
              aria-pressed={category === null}
              onClick={() => setCategory(null)}
            >
              Todas
            </button>
            {categories.map((c) => (
              <button
                key={c.slug}
                type="button"
                className={`chip chip-filter ${category === c.slug ? 'active' : ''}`}
                aria-pressed={category === c.slug}
                onClick={() => setCategory(c.slug)}
              >
                {categoryLabel(c.slug)}
              </button>
            ))}
          </div>
        </FilterMenu>
      </div>

      <Disclaimer />

      {refreshing && <p className="refreshing" role="status">Atualizando…</p>}
      {offline && (
        <p className="offline-banner" role="status">
          Você está offline — mostrando o feed salvo no aparelho. Nada aqui é
          novidade: atualize quando voltar a conexão.
        </p>
      )}
      {error && !loading && (
        <div className="error-box" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void load({ reset: true, cat: category })}
          >
            Tentar novamente
          </button>
        </div>
      )}

      {loading && clusters.length === 0 ? (
        <SkeletonList count={5} />
      ) : clusters.length === 0 && !error ? (
        <p className="empty">Nenhuma notícia nesta categoria por enquanto.</p>
      ) : (
        <div className="feed-list">
          {clusters.map((c) => (
            <Card
              key={c.id}
              cluster={c}
              isFavorite={favoriteIds.has(c.id)}
              onToggleFavorite={onToggleFavorite}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}

      {loadingMore && <SkeletonList count={2} />}
      <div ref={sentinelRef} aria-hidden="true" />
      {!cursor && clusters.length > 0 && !loading && (
        <p className="end-of-feed">Você chegou ao fim do feed.</p>
      )}
    </div>
  );
}
