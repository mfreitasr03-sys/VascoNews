import { useEffect, useState } from 'react';
import {
  clearDeferredPrompt,
  getDeferredPrompt,
  isIos,
  isStandalone,
  onInstallPromptChange,
} from '../lib/install';

// Botão de instalar o portal como app (decisão do Marlon, 2026-12-11:
// "onde o usuário possa bater o olho e instalar").
//
// - variant="banner": faixa bem visível no topo da home, acima da foto
//   da torcida. "Agora não" dispensa por 7 dias, sem insistir a cada
//   visita.
// - variant="settings": seção permanente na Config, para quem
//   dispensou o banner achar depois.
//
// Android/Chrome: o botão abre a instalação oficial do navegador
// (beforeinstallprompt capturado em lib/install.ts). iPhone: o Safari
// não permite instalar por botão, então mostra o passo a passo
// (Compartilhar → Adicionar à Tela de Início) — que também libera as
// notificações push no iPhone. Quem já instalou não vê banner; na
// Config vê a confirmação.

const DISMISS_KEY = 'vasco-news-install-dismissed-at';
const DISMISS_DAYS = 7;

function recentlyDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    const at = Number(raw);
    return (
      Number.isFinite(at) &&
      Date.now() - at < DISMISS_DAYS * 24 * 60 * 60 * 1000
    );
  } catch {
    return false;
  }
}

export function InstallApp({ variant }: { variant: 'banner' | 'settings' }) {
  const [canPrompt, setCanPrompt] = useState(
    () => getDeferredPrompt() !== null,
  );
  const [installed, setInstalled] = useState(() => isStandalone());
  const [dismissed, setDismissed] = useState(
    () => variant === 'banner' && recentlyDismissed(),
  );
  const [showIosSteps, setShowIosSteps] = useState(false);
  const ios = isIos();

  useEffect(() => {
    const update = () => {
      setCanPrompt(getDeferredPrompt() !== null);
      if (isStandalone()) setInstalled(true);
    };
    update();
    return onInstallPromptChange(update);
  }, []);

  const install = async () => {
    const prompt = getDeferredPrompt();
    if (!prompt) return;
    await prompt.prompt();
    const choice = await prompt.userChoice;
    clearDeferredPrompt();
    if (choice.outcome === 'accepted') setInstalled(true);
  };

  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // Sem persistência, dispensa só nesta visita.
    }
    setDismissed(true);
  };

  if (installed) {
    return variant === 'settings' ? (
      <p className="page-note">App instalado neste aparelho.</p>
    ) : null;
  }
  if (dismissed) return null;
  // Sem prompt do navegador e fora do iPhone, não há instalação por
  // botão para oferecer no banner (ex.: desktop sem suporte) — não
  // mostra faixa morta. Na Config, orienta pelo menu do navegador.
  if (!canPrompt && !ios && variant === 'banner') return null;

  const action = canPrompt ? (
    <button
      type="button"
      className="btn btn-primary install-app-button"
      onClick={() => void install()}
    >
      Instalar app
    </button>
  ) : ios ? (
    <button
      type="button"
      className="btn btn-primary install-app-button"
      aria-expanded={showIosSteps}
      onClick={() => setShowIosSteps((v) => !v)}
    >
      Como instalar
    </button>
  ) : (
    <p className="page-note">
      No menu do navegador, toque em "Adicionar à tela inicial" ou
      "Instalar app".
    </p>
  );

  const iosSteps = ios && showIosSteps ? (
    <p className="page-note">
      No Safari, toque em <strong>Compartilhar</strong> e depois em{' '}
      <strong>Adicionar à Tela de Início</strong>. O ícone do Vasco News
      entra na sua tela inicial — e as notificações passam a funcionar.
    </p>
  ) : null;

  if (variant === 'settings') {
    return (
      <div className="install-app-settings">
        {action}
        {iosSteps}
      </div>
    );
  }

  return (
    <section className="install-banner" aria-label="Instalar o aplicativo">
      <div className="install-banner-text">
        <strong>Instale o Vasco News no seu celular</strong>
        <span>
          Ícone na tela inicial, abre igual a aplicativo — e libera as
          notificações de mercado da bola e pré-jogo.
        </span>
        {iosSteps}
      </div>
      <div className="install-banner-actions">
        {action}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={dismiss}
        >
          Agora não
        </button>
      </div>
    </section>
  );
}
