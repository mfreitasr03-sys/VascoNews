import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../lib/push', () => {
  class PushNotConfiguredError extends Error {}
  class PushPermissionError extends Error {}
  return {
    PushNotConfiguredError,
    PushPermissionError,
    getPushState: vi.fn(),
    enablePush: vi.fn(),
    disablePush: vi.fn(),
  };
});

import { SettingsPage } from '../pages/SettingsPage';
import {
  disablePush,
  enablePush,
  getPushState,
  PushNotConfiguredError,
} from '../lib/push';

function renderSettings() {
  return render(<SettingsPage theme="dark" onThemeChange={() => {}} />);
}

describe('Config — notificações push', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('ligar o interruptor ativa e mostra ligado', async () => {
    vi.mocked(getPushState).mockResolvedValue('off');
    vi.mocked(enablePush).mockResolvedValue(undefined);
    renderSettings();

    const toggle = await screen.findByRole('switch', {
      name: 'Notificações de notícias urgentes',
    });
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle).toHaveAttribute('aria-checked', 'true'),
    );
    expect(enablePush).toHaveBeenCalledTimes(1);
  });

  it('desligar o interruptor desativa', async () => {
    vi.mocked(getPushState).mockResolvedValue('on');
    vi.mocked(disablePush).mockResolvedValue(undefined);
    renderSettings();

    const toggle = await screen.findByRole('switch', {
      name: 'Notificações de notícias urgentes',
    });
    await waitFor(() =>
      expect(toggle).toHaveAttribute('aria-checked', 'true'),
    );

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle).toHaveAttribute('aria-checked', 'false'),
    );
    expect(disablePush).toHaveBeenCalledTimes(1);
  });

  it('servidor sem VAPID (503) mostra mensagem e continua desligado', async () => {
    vi.mocked(getPushState).mockResolvedValue('off');
    vi.mocked(enablePush).mockRejectedValue(new PushNotConfiguredError());
    renderSettings();

    const toggle = await screen.findByRole('switch', {
      name: 'Notificações de notícias urgentes',
    });
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(
        screen.getByText(/ainda não foram ativadas no servidor/),
      ).toBeInTheDocument();
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('iPhone sem instalar orienta a tela inicial, sem interruptor', async () => {
    vi.mocked(getPushState).mockResolvedValue('ios-needs-install');
    renderSettings();

    await waitFor(() => {
      expect(screen.getByText(/instale o portal na tela inicial/)).toBeInTheDocument();
    });
    expect(
      screen.queryByRole('switch', {
        name: 'Notificações de notícias urgentes',
      }),
    ).not.toBeInTheDocument();
  });
});
