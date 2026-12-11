// Notificações Web Push no front (backend PR #48).
//
// Assinatura anônima por aparelho, sem cadastro: o navegador assina com
// a chave pública VAPID do servidor e o front registra a assinatura no
// backend (POST /push/subscriptions). Desativar apaga no backend e
// desassina no navegador. O disparo é do backend (mercado da bola e
// pré-jogo, teto de 3 avisos/hora por aparelho); aqui é só ligar/desligar.
//
// Enquanto as chaves VAPID não estiverem no servidor, a API responde
// 503: enablePush lança PushNotConfiguredError e a Config mostra a
// mensagem sem quebrar nada.
//
// iPhone: Web Push só funciona com o portal instalado na tela inicial
// (limitação da Apple). Fora da tela inicial, getPushState devolve
// 'ios-needs-install' para a Config orientar a instalação em vez de
// prometer o que não funciona.

import {
  ApiError,
  deletePushSubscription,
  fetchVapidPublicKey,
  postPushSubscription,
} from '../api';

export type PushState =
  | 'unsupported'
  | 'ios-needs-install'
  | 'denied'
  | 'off'
  | 'on';

export class PushNotConfiguredError extends Error {
  constructor() {
    super('Notificações ainda não ativadas no servidor');
    this.name = 'PushNotConfiguredError';
  }
}

export class PushPermissionError extends Error {
  constructor() {
    super('Permissão de notificação negada');
    this.name = 'PushPermissionError';
  }
}

export function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

export function isStandalone(): boolean {
  try {
    return (
      window.matchMedia?.('(display-mode: standalone)').matches === true ||
      (navigator as { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

export function pushSupported(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export async function getPushState(): Promise<PushState> {
  if (!pushSupported()) {
    return isIos() && !isStandalone() ? 'ios-needs-install' : 'unsupported';
  }
  if (Notification.permission === 'denied') return 'denied';
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  return subscription ? 'on' : 'off';
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(normalized);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export async function enablePush(): Promise<void> {
  let publicKey: string;
  try {
    publicKey = (await fetchVapidPublicKey()).public_key;
  } catch (err) {
    if (err instanceof ApiError && err.status === 503) {
      throw new PushNotConfiguredError();
    }
    throw err;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new PushPermissionError();
  }

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
  });

  try {
    await postPushSubscription({
      ...subscription.toJSON(),
      user_agent: navigator.userAgent,
    });
  } catch (err) {
    // Registro falhou no servidor: desfaz a assinatura local para o
    // estado na tela continuar honesto (desligado).
    await subscription.unsubscribe().catch(() => false);
    if (err instanceof ApiError && err.status === 503) {
      throw new PushNotConfiguredError();
    }
    throw err;
  }
}

export async function disablePush(): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  try {
    await deletePushSubscription(subscription.endpoint);
  } catch {
    // Backend fora do ar: desassina local mesmo assim; a assinatura
    // órfã no servidor expira quando o push falhar por lá.
  }
  await subscription.unsubscribe();
}
