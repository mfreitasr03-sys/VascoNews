import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { InstallApp } from '../components/InstallApp';
import { captureInstallPrompt, clearDeferredPrompt } from '../lib/install';

// Como no main.tsx: captura o convite de instalação do navegador.
captureInstallPrompt();

function stubStandalone(standalone: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: standalone,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

function fireInstallPrompt(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const event = new Event('beforeinstallprompt');
  const prompt = vi.fn(async () => {});
  Object.assign(event, {
    prompt,
    userChoice: Promise.resolve({ outcome }),
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return prompt;
}

describe('InstallApp — instalar o portal como app', () => {
  afterEach(() => {
    clearDeferredPrompt();
    localStorage.clear();
    vi.unstubAllGlobals();
    delete (navigator as { userAgent?: string }).userAgent;
  });

  it('banner aparece com o convite do navegador e instala no toque', async () => {
    stubStandalone(false);
    render(<InstallApp variant="banner" />);
    expect(
      screen.queryByRole('button', { name: 'Instalar app' }),
    ).not.toBeInTheDocument();

    const prompt = fireInstallPrompt('accepted');
    const button = await screen.findByRole('button', {
      name: 'Instalar app',
    });
    expect(
      screen.getByText('Instale o Vasco News no seu celular'),
    ).toBeInTheDocument();

    fireEvent.click(button);
    await waitFor(() => expect(prompt).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Instalar app' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('"Agora não" dispensa e não volta na visita seguinte', () => {
    stubStandalone(false);
    const { unmount } = render(<InstallApp variant="banner" />);
    fireInstallPrompt();
    fireEvent.click(screen.getByRole('button', { name: 'Agora não' }));
    expect(
      screen.queryByText('Instale o Vasco News no seu celular'),
    ).not.toBeInTheDocument();
    unmount();

    render(<InstallApp variant="banner" />);
    expect(
      screen.queryByText('Instale o Vasco News no seu celular'),
    ).not.toBeInTheDocument();
  });

  it('quem já instalou não vê o banner', () => {
    stubStandalone(true);
    render(<InstallApp variant="banner" />);
    fireInstallPrompt();
    expect(
      screen.queryByText('Instale o Vasco News no seu celular'),
    ).not.toBeInTheDocument();
  });

  it('sem convite do navegador e fora do iPhone, banner não aparece', () => {
    stubStandalone(false);
    render(<InstallApp variant="banner" />);
    expect(
      screen.queryByText('Instale o Vasco News no seu celular'),
    ).not.toBeInTheDocument();
  });

  it('iPhone mostra o passo a passo de instalação', () => {
    stubStandalone(false);
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });
    render(<InstallApp variant="banner" />);
    fireEvent.click(screen.getByRole('button', { name: 'Como instalar' }));
    expect(screen.getByText(/Adicionar à Tela de Início/)).toBeInTheDocument();
  });

  it('na Config, botão permanente e confirmação quando instalado', () => {
    stubStandalone(false);
    const { unmount } = render(<InstallApp variant="settings" />);
    fireInstallPrompt();
    expect(
      screen.getByRole('button', { name: 'Instalar app' }),
    ).toBeInTheDocument();
    unmount();

    stubStandalone(true);
    render(<InstallApp variant="settings" />);
    expect(
      screen.getByText('App instalado neste aparelho.'),
    ).toBeInTheDocument();
  });
});
