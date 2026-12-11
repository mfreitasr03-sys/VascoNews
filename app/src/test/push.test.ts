import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../api', () => {
  class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    ApiError,
    fetchVapidPublicKey: vi.fn(),
    postPushSubscription: vi.fn(),
    deletePushSubscription: vi.fn(),
  };
});

import {
  ApiError,
  deletePushSubscription,
  fetchVapidPublicKey,
  postPushSubscription,
} from '../api';
import {
  disablePush,
  enablePush,
  getPushState,
  PushNotConfiguredError,
  PushPermissionError,
} from '../lib/push';

const fakeSubscription = {
  endpoint: 'https://push.example.com/abc',
  toJSON: () => ({
    endpoint: 'https://push.example.com/abc',
    expirationTime: null,
    keys: { p256dh: 'p256', auth: 'auth' },
  }),
  unsubscribe: vi.fn(async () => true),
};

function stubPushEnv(opts: { permission?: string; existing?: unknown } = {}) {
  const registration = {
    pushManager: {
      getSubscription: vi.fn(async () => opts.existing ?? null),
      subscribe: vi.fn(async () => fakeSubscription),
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { ready: Promise.resolve(registration) },
    configurable: true,
  });
  vi.stubGlobal('PushManager', class {});
  const notification = {
    permission: opts.permission ?? 'default',
    requestPermission: vi.fn(async () => 'granted'),
  };
  vi.stubGlobal('Notification', notification);
  return { registration, notification };
}

const VAPID_KEY = `B${'A'.repeat(86)}`;

describe('lib/push', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // Remove o serviceWorker stubado para o próximo teste.
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it('sem suporte no navegador, estado é unsupported', async () => {
    await expect(getPushState()).resolves.toBe('unsupported');
  });

  it('iPhone fora da tela inicial pede instalação', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });
    try {
      await expect(getPushState()).resolves.toBe('ios-needs-install');
    } finally {
      // Restaura o userAgent do jsdom removendo a propriedade própria.
      delete (navigator as { userAgent?: string }).userAgent;
    }
  });

  it('permissão negada vira estado denied', async () => {
    stubPushEnv({ permission: 'denied' });
    await expect(getPushState()).resolves.toBe('denied');
  });

  it('sem assinatura é off; com assinatura é on', async () => {
    stubPushEnv({ existing: null });
    await expect(getPushState()).resolves.toBe('off');
    stubPushEnv({ existing: fakeSubscription });
    await expect(getPushState()).resolves.toBe('on');
  });

  it('ativar com VAPID não configurado (503) não assina nada', async () => {
    const { registration } = stubPushEnv();
    vi.mocked(fetchVapidPublicKey).mockRejectedValue(
      new ApiError(503, 'API 503'),
    );
    await expect(enablePush()).rejects.toBeInstanceOf(PushNotConfiguredError);
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(postPushSubscription).not.toHaveBeenCalled();
  });

  it('ativar com permissão negada lança PushPermissionError', async () => {
    const { notification } = stubPushEnv();
    vi.mocked(fetchVapidPublicKey).mockResolvedValue({
      public_key: VAPID_KEY,
    });
    notification.requestPermission.mockResolvedValue('denied');
    await expect(enablePush()).rejects.toBeInstanceOf(PushPermissionError);
    expect(postPushSubscription).not.toHaveBeenCalled();
  });

  it('ativar assina no navegador e registra no backend', async () => {
    const { registration } = stubPushEnv();
    vi.mocked(fetchVapidPublicKey).mockResolvedValue({
      public_key: VAPID_KEY,
    });
    vi.mocked(postPushSubscription).mockResolvedValue({ ok: true });

    await enablePush();

    expect(registration.pushManager.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ userVisibleOnly: true }),
    );
    expect(postPushSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'https://push.example.com/abc',
        keys: { p256dh: 'p256', auth: 'auth' },
        user_agent: expect.any(String),
      }),
    );
  });

  it('registro 503 no backend desfaz a assinatura local', async () => {
    stubPushEnv();
    vi.mocked(fetchVapidPublicKey).mockResolvedValue({
      public_key: VAPID_KEY,
    });
    vi.mocked(postPushSubscription).mockRejectedValue(
      new ApiError(503, 'API 503'),
    );
    await expect(enablePush()).rejects.toBeInstanceOf(PushNotConfiguredError);
    expect(fakeSubscription.unsubscribe).toHaveBeenCalled();
  });

  it('desativar apaga no backend e desassina no navegador', async () => {
    stubPushEnv({ existing: fakeSubscription });
    vi.mocked(deletePushSubscription).mockResolvedValue({
      ok: true,
      removed: 1,
    });
    await disablePush();
    expect(deletePushSubscription).toHaveBeenCalledWith(
      'https://push.example.com/abc',
    );
    expect(fakeSubscription.unsubscribe).toHaveBeenCalled();
  });
});
