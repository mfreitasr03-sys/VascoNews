import { useCallback, useEffect, useState } from 'react';
import type { ClusterCard, PublicArticle } from './types';
import { fetchArticle } from './api';
import { loadFavorites, loadTheme, saveTheme, toggleFavorite, type Theme } from './lib/storage';
import { FeedPage } from './pages/FeedPage';
import { VideosPage } from './pages/VideosPage';
import { SearchPage } from './pages/SearchPage';
import { FavoritesPage } from './pages/FavoritesPage';
import { SettingsPage } from './pages/SettingsPage';
import { ClusterDetail } from './components/ClusterDetail';
import { ArticleDetail } from './components/ArticleDetail';
import { HomeView } from './components/HomeView';

// Etapa 3.7: a aba 'Vídeos' substitui a 'Em alta' (🔥) na barra inferior.
type Tab = 'feed' | 'videos' | 'search' | 'favorites' | 'settings';

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'feed', label: 'Feed', icon: '📰' },
  { id: 'videos', label: 'Vídeos', icon: '▶' },
  { id: 'search', label: 'Buscar', icon: '🔍' },
  { id: 'favorites', label: 'Favoritos', icon: '☆' },
  { id: 'settings', label: 'Config', icon: '⚙' },
];

const TAB_TITLES: Record<Tab, string> = {
  feed: 'Feed',
  videos: 'Vídeos',
  search: 'Buscar',
  favorites: 'Favoritos',
  settings: 'Configurações',
};

export function App() {
  const [tab, setTab] = useState<Tab>('feed');
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(
    () => new Set(loadFavorites().map((f) => f.id)),
  );
  const [selected, setSelected] = useState<ClusterCard | null>(null);
  // Etapa 3.8b: artigo avulso aberto a partir da busca (detalhe próprio,
  // sem cluster — ver ArticleDetail).
  const [selectedArticle, setSelectedArticle] = useState<PublicArticle | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  // Home sem cards (3.6e): a aba Feed mostra a foto da torcida (HomeView)
  // e, logo abaixo, a lista completa de notícias — numa única rolagem.

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveTheme(theme);
  }, [theme]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const handleToggleFavorite = useCallback((cluster: ClusterCard) => {
    toggleFavorite(cluster);
    setFavoriteIds(new Set(loadFavorites().map((f) => f.id)));
  }, []);

  const openCluster = useCallback((cluster: ClusterCard) => {
    setSelected(cluster);
    window.scrollTo(0, 0);
  }, []);

  const openArticle = useCallback((article: PublicArticle) => {
    setSelectedArticle(article);
    window.scrollTo(0, 0);
  }, []);

  // Deep link da notificação push (?artigo=<id>): o app não tem rota de
  // detalhe, então a abertura lê o parâmetro e abre a matéria. Com o app
  // já aberto, o service worker manda a URL por postMessage
  // (public/push-handler.js) e a matéria abre sem recarregar.
  useEffect(() => {
    const openFromUrl = (url: string) => {
      let id: string | null = null;
      try {
        id = new URL(url, window.location.origin).searchParams.get('artigo');
      } catch {
        return;
      }
      if (!id) return;
      fetchArticle(id)
        .then((article) => {
          setSelected(null);
          setSelectedArticle(article);
          window.scrollTo(0, 0);
          // Limpa o parâmetro: atualizar a página não reabre a matéria.
          window.history.replaceState(null, '', window.location.pathname);
        })
        .catch(() => {
          // Matéria removida ou API fora: fica no feed, sem erro na tela.
        });
    };
    openFromUrl(window.location.href);
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type === 'vasco-open-url' && typeof data.url === 'string') {
        openFromUrl(data.url);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, []);

  // Etapa 3.8e: a troca de tema saiu do cabeçalho — vive na aba Config
  // (SettingsPage), com o mesmo comportamento e persistência.
  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <img className="brand-mark-img" src="/icon.svg" alt="" aria-hidden="true" />
          <div>
            <h1 className="brand-name">Vasco News</h1>
            <p className="brand-sub">Portal independente · não oficial</p>
          </div>
        </div>
      </header>

      {!online && (
        <p className="offline-banner offline-banner-top" role="status">
          Sem conexão — o app mostra o conteúdo já salvo no aparelho.
        </p>
      )}

      <main className="app-main">
        {selected ? (
          <ClusterDetail cluster={selected} onClose={() => setSelected(null)} />
        ) : selectedArticle ? (
          <ArticleDetail
            article={selectedArticle}
            onClose={() => setSelectedArticle(null)}
          />
        ) : (
          <>
            {tab === 'feed' ? (
              <>
                <HomeView />
                <FeedPage
                  favoriteIds={favoriteIds}
                  onToggleFavorite={handleToggleFavorite}
                  onOpen={openCluster}
                />
              </>
            ) : (
              <h1 className="page-title">{TAB_TITLES[tab]}</h1>
            )}
            {tab === 'videos' && <VideosPage />}
            {tab === 'search' && <SearchPage onOpen={openArticle} />}
            {tab === 'favorites' && <FavoritesPage />}
            {tab === 'settings' && <SettingsPage theme={theme} onThemeChange={setTheme} />}
          </>
        )}
      </main>

      <nav className="tab-bar" aria-label="Navegação principal">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`tab-btn ${tab === t.id && !selected && !selectedArticle ? 'active' : ''}`}
            aria-current={tab === t.id && !selected && !selectedArticle ? 'page' : undefined}
            onClick={() => {
              setSelected(null);
              setSelectedArticle(null);
              setTab(t.id);
            }}
          >
            <span className="tab-icon" aria-hidden="true">{t.icon}</span>
            <span className="tab-label">{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

