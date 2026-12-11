import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCategories, fetchFeed } from '../api';
import type { CategoryInfo, ClusterCard, FeedResponse } from '../types';
import { categoryLabel } from '../types';
import { loadFeedCache, saveFeedCache } from '../lib/offline';
import { ClusterCard as Card } from '../components/ClusterCard';
import { SkeletonList } from '../components/Skeleton';
import { FilterMenu } from '../components/FilterMenu';

const FALLBACK_CATEGORIES: CategoryInfo[] = [
  { slug: 'jogo', name: 'Jogo' },
  { slug: 'mercado-da-bola', name: 'Mercado da bola' },
  { slug: 'base', name: 'Base' },
  { slug: 'saf', name: 'SAF' },
  { slug: 'bastidores', name: 'Bastidores' },
  { slug: 'torcida', name: 'Torcida' },
];

// Atualização automática (Etapa 3.8f): checagem de notícias novas ao
// voltar para a aba e a cada 5 minutos com a aba visível. A coleta do
// backend roda a cada 10 minutos; checar mais rápido que 5 não pega
// nada antes e só gasta requisição.
const NEW_CHECK_INTERVAL_MS = 5 * 60 * 1000;
// Retorno rápido à aba (alt-tab) não dispara checagem nova: nesse caso
// a lista tem no máximo 1 minuto de idade.
const NEW_CHECK_MIN_GAP_MS = 60 * 1000;
// Perto do topo da página, notícia nova entra direto na lista; rolado
// para baixo (lendo), entra só o aviso, sem empurrar o conteúdo.
const AT_TOP_SCROLL_Y = 100;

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
  // Notícias novas detectadas aguardando o toque para atualizar (3.8f).
  const [pendingNew, setPendingNew] = useState<{
    count: number;
    capped: boolean;
    page: FeedResponse;
  } | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const touchStartY = useRef<number | null>(null);
  const pullDistance = useRef(0);
  const categoryRef = useRef<string | null>(null);
  const clustersRef = useRef<ClusterCard[]>([]);
  const checkingNewRef = useRef(false);
  const lastCheckRef = useRef(0);

  useEffect(() => {
    categoryRef.current = category;
    // Trocar de categoria troca a lista: aviso da lista anterior sai.
    setPendingNew(null);
  }, [category]);

  useEffect(() => {
    clustersRef.current = clusters;
  }, [clusters]);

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
        setPendingNew(null);
        lastCheckRef.current = Date.now();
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

  const applyFreshPage = useCallback((page: FeedResponse, cat: string | null) => {
    setClusters(page.clusters);
    setCursor(page.next_cursor);
    setOffline(false);
    setError(null);
    setPendingNew(null);
    if (!cat) void saveFeedCache(page.clusters, null);
  }, []);

  // Checagem de notícias novas (3.8f): busca a primeira página da
  // categoria atual e conta quantos itens vêm antes do primeiro item
  // da lista em tela. No topo, aplica direto; rolado, só mostra o
  // aviso. Sem polling com a aba oculta e sem requisição duplicada
  // (trava de checagem em andamento + intervalo mínimo entre checagens,
  // o que também cobre visibilitychange e focus disparando juntos).
  const checkForNew = useCallback(async () => {
    if (document.hidden || checkingNewRef.current) return;
    const now = Date.now();
    if (now - lastCheckRef.current < NEW_CHECK_MIN_GAP_MS) return;
    lastCheckRef.current = now;
    checkingNewRef.current = true;
    const cat = categoryRef.current;
    try {
      const page = await fetchFeed({ category: cat ?? undefined, limit: 20 });
      // Categoria trocou durante a checagem: o resultado é de outra lista.
      if (categoryRef.current !== cat) return;
      setOffline(false);
      const firstId = clustersRef.current[0]?.id;
      if (!firstId) {
        // Lista vazia (ou erro): notícia nova entra direto.
        if (page.clusters.length > 0) applyFreshPage(page, cat);
        return;
      }
      const idx = page.clusters.findIndex((c) => c.id === firstId);
      const count = idx === -1 ? page.clusters.length : idx;
      if (count === 0) {
        setPendingNew(null);
        return;
      }
      if (window.scrollY <= AT_TOP_SCROLL_Y) {
        applyFreshPage(page, cat);
      } else {
        setPendingNew({ count, capped: idx === -1, page });
      }
    } catch {
      // Checagem em segundo plano falhou: mantém a lista atual, sem
      // erro na tela — a próxima checagem tenta de novo.
    } finally {
      checkingNewRef.current = false;
    }
  }, [applyFreshPage]);

  // Ao voltar para a aba e a cada 5 minutos com a aba visível. A
  // abertura já busca no load() inicial; aqui é o retorno e a checagem
  // periódica.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkForNew();
    };
    const onFocus = () => void checkForNew();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    const timer = setInterval(() => void checkForNew(), NEW_CHECK_INTERVAL_MS);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [checkForNew]);

  const applyPendingNew = () => {
    if (!pendingNew) return;
    applyFreshPage(pendingNew.page, categoryRef.current);
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  };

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

      {pendingNew && (
        <button
          type="button"
          className="new-items-banner"
          onClick={applyPendingNew}
        >
          {pendingNew.count === 1
            ? '1 notícia nova — tocar para atualizar'
            : `${pendingNew.count}${pendingNew.capped ? '+' : ''} notícias novas — tocar para atualizar`}
        </button>
      )}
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
