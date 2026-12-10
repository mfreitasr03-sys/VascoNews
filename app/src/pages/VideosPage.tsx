import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCategories, fetchVideos } from '../api';
import type { CategoryInfo, PublicVideo } from '../types';
import { VIDEO_CHANNELS, categoryLabel } from '../types';
import { VideoCard } from '../components/VideoCard';
import { VideoPlayer } from '../components/VideoPlayer';
import { SkeletonList } from '../components/Skeleton';
import { FilterMenu } from '../components/FilterMenu';

// Aba Vídeos (Etapa 3.7, front): GET /videos do backend (PR #16) com
// filtros por canal, categoria e ao vivo, paginado por cursor (mesmo
// padrão do FeedPage). Sem endpoint de canais no backend: a lista de
// canais é a mesma de config/youtube.channels.json (4 canais enviados
// por Marlon). A aba pode começar vazia até a primeira rodada de
// ingestão de vídeos: lista vazia é estado vazio, nunca erro.
const FALLBACK_CATEGORIES: CategoryInfo[] = [
  { slug: 'jogo', name: 'Jogo' },
  { slug: 'mercado-da-bola', name: 'Mercado da bola' },
  { slug: 'base', name: 'Base' },
  { slug: 'saf', name: 'SAF' },
  { slug: 'bastidores', name: 'Bastidores' },
  { slug: 'torcida', name: 'Torcida' },
];

export function VideosPage() {
  const [channel, setChannel] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [liveOnly, setLiveOnly] = useState(false);
  const [videos, setVideos] = useState<PublicVideo[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<PublicVideo | null>(null);
  const [categories, setCategories] = useState<CategoryInfo[]>(FALLBACK_CATEGORIES);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(
    async (opts: { reset: boolean; ch: string | null; cat: string | null; live: boolean }) => {
      if (opts.reset) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      try {
        const page = await fetchVideos({
          channel: opts.ch ?? undefined,
          category: opts.cat ?? undefined,
          live: opts.live ? true : undefined,
          limit: 20,
        });
        setVideos(page.videos);
        setCursor(page.next_cursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao carregar os vídeos');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || loading) return;
    setLoadingMore(true);
    try {
      const page = await fetchVideos({
        channel: channel ?? undefined,
        category: category ?? undefined,
        live: liveOnly ? true : undefined,
        cursor,
        limit: 20,
      });
      setVideos((prev) => [...prev, ...page.videos]);
      setCursor(page.next_cursor);
    } catch {
      // Falha ao paginar: mantém o que já foi carregado; o usuário pode
      // tentar de novo rolando (o sentinel dispara novamente).
      setLoadingMore(false);
      return;
    }
    setLoadingMore(false);
  }, [cursor, loadingMore, loading, channel, category, liveOnly]);

  useEffect(() => {
    void load({ reset: true, ch: channel, cat: category, live: liveOnly });
  }, [channel, category, liveOnly, load]);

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

  // Etapa 3.8e: ao abrir o player (play ou "Assistir"), rola a página até
  // ele — antes a tela ficava parada e o usuário podia achar que o vídeo
  // não estava rodando. Os dois pontos de entrada passam por `selected`.
  useEffect(() => {
    if (selected) {
      playerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }, [selected]);

  const hasFilters = channel !== null || category !== null || liveOnly;

  // Indicação compacta do filtro ativo no botão do menu.
  const activeParts: string[] = [];
  const activeChannel = VIDEO_CHANNELS.find((c) => c.slug === channel);
  if (activeChannel) activeParts.push(activeChannel.name);
  if (category) activeParts.push(categoryLabel(category));
  if (liveOnly) activeParts.push('Ao vivo');
  const activeSummary = activeParts.length > 0 ? activeParts.join(' · ') : 'Todos';

  return (
    <div>
      <div className="section-header">
        <h2 className="feed-title">
          Vídeos do <span className="feed-title-accent">Gigante</span>
        </h2>
        <FilterMenu label="Filtros" activeLabel={activeSummary}>
          <p className="filter-menu-group-label">Canal</p>
          <div className="filters" role="group" aria-label="Filtrar por canal">
            <button
              type="button"
              className={`chip chip-filter ${channel === null ? 'active' : ''}`}
              aria-pressed={channel === null}
              onClick={() => setChannel(null)}
            >
              Todos os canais
            </button>
            {VIDEO_CHANNELS.map((c) => (
              <button
                key={c.slug}
                type="button"
                className={`chip chip-filter ${channel === c.slug ? 'active' : ''}`}
                aria-pressed={channel === c.slug}
                onClick={() => setChannel(c.slug)}
              >
                {c.name}
              </button>
            ))}
          </div>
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
          <p className="filter-menu-group-label">Ao vivo</p>
          <div className="filters" role="group" aria-label="Filtrar ao vivo">
            <button
              type="button"
              className={`chip chip-filter ${liveOnly ? 'active' : ''}`}
              aria-pressed={liveOnly}
              onClick={() => setLiveOnly((v) => !v)}
            >
              ● Só ao vivo
            </button>
          </div>
        </FilterMenu>
      </div>
      <p className="page-note">
        Vídeos dos canais do Vasco no YouTube — só o player oficial e o link
        original. Nada é baixado nem hospedado aqui.
      </p>

      {selected && (
        <div ref={playerRef}>
          <VideoPlayer video={selected} onClose={() => setSelected(null)} />
        </div>
      )}

      {error && !loading && (
        <div className="error-box" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void load({ reset: true, ch: channel, cat: category, live: liveOnly })}
          >
            Tentar novamente
          </button>
        </div>
      )}

      {loading && videos.length === 0 ? (
        <SkeletonList count={5} />
      ) : videos.length === 0 && !error ? (
        <p className="empty">
          {hasFilters
            ? 'Nenhum vídeo com esses filtros por enquanto.'
            : 'Nenhum vídeo ainda — os vídeos dos canais do Vasco aparecem aqui após a primeira coleta.'}
        </p>
      ) : (
        <div className="feed-list">
          {videos.map((v) => (
            <VideoCard key={v.id} video={v} onPlay={setSelected} />
          ))}
        </div>
      )}

      {loadingMore && <SkeletonList count={2} />}
      <div ref={sentinelRef} aria-hidden="true" />
      {!cursor && videos.length > 0 && !loading && (
        <p className="end-of-feed">Você chegou ao fim dos vídeos.</p>
      )}
    </div>
  );
}
