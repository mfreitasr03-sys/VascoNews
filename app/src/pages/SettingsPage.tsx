import { useState } from 'react';
import { ALERT_TOPICS, categoryLabel, type AlertTopic } from '../types';
import { loadAlerts, saveAlerts, type AlertPrefs } from '../lib/storage';
import type { Theme } from '../lib/storage';
import { Disclaimer } from '../components/Disclaimer';
import { FaqPage } from './FaqPage';

// Configurações: tema + alertas por tema.
// Alertas: só interface + persistência local nesta etapa. O envio (push)
// é da Etapa 4 — ligar um tema aqui NÃO dispara nenhuma notificação hoje.
export function SettingsPage({
  theme,
  onThemeChange,
}: {
  theme: Theme;
  onThemeChange: (t: Theme) => void;
}) {
  const [alerts, setAlerts] = useState<AlertPrefs>(() => loadAlerts());
  const [showFaq, setShowFaq] = useState(false);

  const toggle = (topic: AlertTopic) => {
    const next = { ...alerts, [topic]: !alerts[topic] };
    setAlerts(next);
    saveAlerts(next);
  };

  if (showFaq) {
    return <FaqPage onBack={() => setShowFaq(false)} />;
  }

  return (
    <div>
      <Disclaimer />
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

      <section className="settings-section" aria-labelledby="alertas-titulo">
        <h2 id="alertas-titulo">Alertas por tema</h2>
        <p className="page-note">
          Escolha os temas para receber alertas. Nesta etapa as preferências
          só ficam salvas no aparelho — o envio de notificações chega na
          Etapa 4.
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
        <img className="about-logo" src="/logo.svg" alt="Vasco News — Portal independente" />
        <p className="page-note">
          Vasco News — portal independente de notícias sobre o Vasco da
          Gama. Não é oficial e não tem vínculo com o clube. Mostramos apenas
          título, trecho curto e link para a fonte original; nunca o texto
          completo. Versão 0.1.0 (Etapa 3).
        </p>
        <button type="button" className="btn" onClick={() => setShowFaq(true)}>
          Perguntas frequentes
        </button>
      </section>
    </div>
  );
}
