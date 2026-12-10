import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchArticles, fetchSources } from '../api';
import type { PublicArticle, SourceInfo } from '../types';
import { ArticleCard } from '../components/ArticleCard';
import { SkeletonList } from '../components/Skeleton';
import { Disclaimer } from '../components/Disclaimer';

// Busca: usa o ?q= do backend (full-text em português sobre o índice
// do Postgres). Busca artigos, não clusters — o backend não tem busca
// por cluster na Etapa 2. Debounce de 400 ms para não disparar a cada tecla.
// Etapa 3.8b: tocar num resultado abre o detalhe do artigo (onOpen).
export function SearchPage({ onOpen }: { onOpen: (article: PublicArticle) => void }) {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [source, setSource] = useState<string>('');
  const [articles, setArticles] = useState<PublicArticle[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 400);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    void fetchSources()
      .then((s) => setSources(s.filter((x) => x.active)))
      .catch(() => undefined);
  }, []);

  const runSearch = useCallback(
    async (q: string, src: string, cursorToUse?: string) => {
      if (q.length < 2) return;
      if (cursorToUse) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const page = await fetchArticles({
          q,
          source: src || undefined,
          cursor: cursorToUse,
          limit: 20,
        });
        setArticles((prev) => (cursorToUse ? [...prev, ...page.articles] : page.articles));
        setCursor(page.next_cursor);
        setSearched(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha na busca');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (debounced.length < 2) {
      setArticles([]);
      setCursor(null);
      setSearched(false);
      return;
    }
    void runSearch(debounced, source);
  }, [debounced, source, runSearch]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && cursor && !loadingMore) {
          void runSearch(debounced, source, cursor);
        }
      },
      { rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, loadingMore, debounced, source, runSearch]);

  return (
    <div>
      <Disclaimer />
      <form
        className="search-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setDebounced(query.trim());
        }}
      >
        <label className="sr-only" htmlFor="search-input">
          Buscar notícias
        </label>
        <input
          id="search-input"
          className="search-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar: jogador, jogo, SAF…"
          autoComplete="off"
        />
        <label className="sr-only" htmlFor="search-source">
          Filtrar por fonte
        </label>
        <select
          id="search-source"
          className="search-select"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        >
          <option value="">Todas as fontes</option>
          {sources.map((s) => (
            <option key={s.slug} value={s.slug}>
              {s.name}
            </option>
          ))}
        </select>
      </form>

      {debounced.length > 0 && debounced.length < 2 && (
        <p className="page-note">Digite ao menos 2 caracteres para buscar.</p>
      )}
      {loading && <SkeletonList count={3} />}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {searched && !loading && articles.length === 0 && !error && (
        <p className="empty">Nenhum resultado para “{debounced}”.</p>
      )}
      {!searched && !loading && (
        <p className="page-note">
          A busca usa o índice de texto do backend — tente um nome de jogador,
          “São Januário” ou “mercado”.
        </p>
      )}
      <div className="feed-list">
        {articles.map((a) => (
          <ArticleCard key={a.id} article={a} onOpen={onOpen} />
        ))}
      </div>
      {loadingMore && <SkeletonList count={2} />}
      <div ref={sentinelRef} aria-hidden="true" />
    </div>
  );
}

