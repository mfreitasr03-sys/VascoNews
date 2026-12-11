import { useEffect, useState } from 'react';
import { ALERT_TOPICS, categoryLabel, type AlertTopic } from '../types';
import { loadAlerts, saveAlerts, type AlertPrefs } from '../lib/storage';
import type { Theme } from '../lib/storage';
import {
  disablePush,
  enablePush,
  getPushState,
  PushNotConfiguredError,
  PushPermissionError,
  type PushState,
} from '../lib/push';
import { FaqPage } from './FaqPage';
import { InstallApp } from '../components/InstallApp';

// Configurações: tema + notificações + alertas por tema.
// Notificações (Web Push, backend PR #48): ligar/desligar neste aparelho,
// sem cadastro; o disparo é do backend (mercado da bola e pré-jogo).
// Alertas por tema: preferências salvas no aparelho — ainda não filtram
// os avisos; ligar um tema aqui NÃO muda o que chega hoje.
export function SettingsPage({
  theme,
  onThemeChange,
}: {
  theme: Theme;
  onThemeChange: (t: Theme) => void;
}) {
  const [alerts, setAlerts] = useState<AlertPrefs>(() => loadAlerts());
  const [showFaq, setShowFaq] = useState(false);
  const [pushState, setPushState] = useState<PushState | 'loading'>('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNote, setPushNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getPushState()
      .then((state) => {
        if (alive) setPushState(state);
      })
      .catch(() => {
        if (alive) setPushState('off');
      });
    return () => {
      alive = false;
    };
  }, []);

  const toggle = (topic: AlertTopic) => {
    const next = { ...alerts, [topic]: !alerts[topic] };
    setAlerts(next);
    saveAlerts(next);
  };

  const togglePush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushNote(null);
    try {
      if (pushState === 'on') {
        await disablePush();
        setPushState('off');
      } else {
        await enablePush();
        setPushState('on');
      }
    } catch (err) {
      if (err instanceof PushNotConfiguredError) {
        setPushNote(
          'As notificações ainda não foram ativadas no servidor. Tente de novo mais tarde.',
        );
      } else if (err instanceof PushPermissionError) {
        setPushState('denied');
      } else {
        setPushNote('Não foi possível ativar as notificações. Tente de novo.');
      }
    } finally {
      setPushBusy(false);
    }
  };

  if (showFaq) {
    return <FaqPage onBack={() => setShowFaq(false)} />;
  }

  return (
    <div>
      <section className="settings-section" aria-labelledby="tema-titulo">
        <h2 id="tema-titulo">Aparência</h2>
        <div className="segmented" role="group" aria-label="Tema do app">
          <button
            type="button"
            className={theme === 'dark' ? 'active' : ''}
            aria-pressed={theme === 'dark'}
            onClick={() => onThemeChange('dark')}
          >
            Escuro
          </button>
          <button
            type="button"
            className={theme === 'light' ? 'active' : ''}
            aria-pressed={theme === 'light'}
            onClick={() => onThemeChange('light')}
          >
            Claro
          </button>
        </div>
        <p className="page-note">O padrão é o modo escuro.</p>
      </section>

      <section className="settings-section" aria-labelledby="app-titulo">
        <h2 id="app-titulo">Aplicativo</h2>
        <p className="page-note">
          Instale o Vasco365 na tela inicial: abre igual a aplicativo e
          libera as notificações.
        </p>
        <InstallApp variant="settings" />
      </section>

      <section className="settings-section" aria-labelledby="notificacoes-titulo">
        <h2 id="notificacoes-titulo">Notificações</h2>
        <p className="page-note">
          Avisos de mercado da bola e pré-jogo neste aparelho, sem cadastro.
          No máximo 3 por hora.
        </p>
        {pushState === 'unsupported' ? (
          <p className="page-note">Este navegador não suporta notificações.</p>
        ) : pushState === 'ios-needs-install' ? (
          <p className="page-note">
            No iPhone, instale o portal na tela inicial (Compartilhar →
            Adicionar à Tela de Início) para receber notificações.
          </p>
        ) : (
          <ul className="settings-list">
            <li className="settings-row">
              <span>Notícias urgentes</span>
              <button
                type="button"
                role="switch"
                aria-checked={pushState === 'on'}
                aria-label="Notificações de notícias urgentes"
                className={`switch ${pushState === 'on' ? 'on' : ''}`}
                disabled={
                  pushBusy || pushState === 'loading' || pushState === 'denied'
                }
                onClick={() => void togglePush()}
              >
                <span className="switch-knob" />
              </button>
            </li>
          </ul>
        )}
        {pushState === 'denied' && (
          <p className="page-note">
            Permissão negada. Libere as notificações nas configurações do
            navegador para ativar.
          </p>
        )}
        {pushNote && (
          <p className="page-note" role="status">
            {pushNote}
          </p>
        )}
      </section>

      <section className="settings-section" aria-labelledby="alertas-titulo">
        <h2 id="alertas-titulo">Alertas por tema</h2>
        <p className="page-note">
          Escolha os temas que você acompanha. As preferências ficam salvas
          no aparelho; os avisos de hoje cobrem mercado da bola e pré-jogo
          (seção Notificações acima).
        </p>
        <ul className="settings-list">
          {ALERT_TOPICS.map((topic) => (
            <li key={topic} className="settings-row">
              <span>{categoryLabel(topic)}</span>
              <button
                type="button"
                role="switch"
                aria-checked={alerts[topic]}
                aria-label={`Alertas de ${categoryLabel(topic)}`}
                className={`switch ${alerts[topic] ? 'on' : ''}`}
                onClick={() => toggle(topic)}
              >
                <span className="switch-knob" />
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="settings-section" aria-labelledby="sobre-titulo">
        <h2 id="sobre-titulo">Sobre</h2>
        <img className="about-logo" src="/logo.svg" alt="Vasco365 — Portal independente" />
        <p className="page-note">
          Vasco365 — 365 dias ligado no Vascão. Portal independente, não
          oficial.
        </p>
        <p className="page-note">Versão 0.1.0 (Etapa 3).</p>
        <button type="button" className="btn" onClick={() => setShowFaq(true)}>
          Perguntas frequentes
        </button>
      </section>
    </div>
  );
}
