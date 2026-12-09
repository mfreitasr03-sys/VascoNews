import { useCallback, useEffect, useState } from 'react';
import type { ClusterCard } from './types';
import { loadFavorites, loadTheme, saveTheme, toggleFavorite, type Theme } from './lib/storage';
import { FeedPage } from './pages/FeedPage';
import { TrendingPage } from './pages/TrendingPage';
import { SearchPage } from './pages/SearchPage';
import { FavoritesPage } from './pages/FavoritesPage';
import { SettingsPage } from './pages/SettingsPage';
import { ClusterDetail } from './components/ClusterDetail';

type Tab = 'feed' | 'trending' | 'search' | 'favorites' | 'settings';

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'feed', label: 'Feed', icon: '📰' },
  { id: 'trending', label: 'Em alta', icon: '🔥' },
  { id: 'search', label: 'Buscar', icon: '🔍' },
  { id: 'favorites', label: 'Favoritos', icon: '☆' },
  { id: 'settings', label: 'Config', icon: '⚙' },
];

const TAB_TITLES: Record<Tab, string> = {
  feed: 'Feed',
  trending: 'Em alta',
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
  const [online, setOnline] = useState(() => navigator.onLine);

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
        <button
          type="button"
          className="btn btn-ghost theme-toggle"
          aria-label={theme === 'dark' ? 'Mudar para modo claro' : 'Mudar para modo escuro'}
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? '☀ Claro' : '☾ Escuro'}
        </button>
      </header>

      {!online && (
        <p className="offline-banner offline-banner-top" role="status">
          Sem conexão — o app mostra o conteúdo já salvo no aparelho.
        </p>
      )}

      <main className="app-main">
        {selected ? (
          <ClusterDetail cluster={selected} onClose={() => setSelected(null)} />
        ) : (
          <>
            {tab === 'feed' ? (
              <section className="hero" aria-label="Últimas do Gigante">
                <img className="hero-logo" src="/logo.svg" alt="Vasco News — Portal independente" />
                <h1 className="hero-title">
                  Últimas do <span className="hero-gold">Gigante</span>
                </h1>
                <p className="hero-sub">Portal independente · não oficial</p>
              </section>
            ) : (
              <h1 className="page-title">{TAB_TITLES[tab]}</h1>
            )}
            {tab === 'feed' && (
              <FeedPage
                favoriteIds={favoriteIds}
                onToggleFavorite={handleToggleFavorite}
                onOpen={openCluster}
              />
            )}
            {tab === 'trending' && (
              <TrendingPage
                favoriteIds={favoriteIds}
                onToggleFavorite={handleToggleFavorite}
                onOpen={openCluster}
              />
            )}
            {tab === 'search' && <SearchPage />}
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
            className={`tab-btn ${tab === t.id && !selected ? 'active' : ''}`}
            aria-current={tab === t.id && !selected ? 'page' : undefined}
            onClick={() => {
              setSelected(null);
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
