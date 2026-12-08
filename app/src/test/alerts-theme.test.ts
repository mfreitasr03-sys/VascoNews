import { describe, expect, it, beforeEach } from 'vitest';
import { defaultAlerts, loadAlerts, loadTheme, saveAlerts, saveTheme } from '../lib/storage';

describe('alertas por tema', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('padrão é opt-in: tudo desligado', () => {
    expect(defaultAlerts()).toEqual({
      jogo: false,
      'mercado-da-bola': false,
      base: false,
      saf: false,
      bastidores: false,
    });
    expect(loadAlerts()).toEqual(defaultAlerts());
  });

  it('persiste a preferência ligada', () => {
    const prefs = loadAlerts();
    prefs.jogo = true;
    prefs.saf = true;
    saveAlerts(prefs);
    expect(loadAlerts().jogo).toBe(true);
    expect(loadAlerts().saf).toBe(true);
    expect(loadAlerts().base).toBe(false);
  });
});

describe('tema', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('padrão é escuro', () => {
    expect(loadTheme()).toBe('dark');
  });

  it('persiste claro e volta para escuro', () => {
    saveTheme('light');
    expect(loadTheme()).toBe('light');
    saveTheme('dark');
    expect(loadTheme()).toBe('dark');
  });
});
