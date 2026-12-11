import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@fontsource/oswald/500.css';
import '@fontsource/oswald/600.css';
import '@fontsource/oswald/700.css';
import '@fontsource/archivo/400.css';
import '@fontsource/archivo/500.css';
import '@fontsource/archivo/600.css';
import '@fontsource/archivo/700.css';
import './styles.css';
import './videos.css';
import './filter-menu.css';
import './article-full.css';
import { captureInstallPrompt } from './lib/install';

// Captura o convite de instalação do navegador antes de renderizar,
// para o botão "Instalar app" não perder o evento se ele disparar cedo.
captureInstallPrompt();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
