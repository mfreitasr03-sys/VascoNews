// youtube-channels.ts — canais do YouTube da Etapa 3.7.
//
// Lista em config/youtube.channels.json (nome, handle, channel_id,
// categoria padrão, ativo). NENHUM channel_id vive fixo no código:
// o arquivo é a única fonte, e o loader VALIDA o formato (UC + 22
// caracteres — o formato dos IDs de canal do YouTube). ID inválido
// derruba o carregamento com erro explícito, em vez de ingerir o
// canal errado em silêncio.
//
// Coleta por RSS público do canal:
//   https://www.youtube.com/feeds/videos.xml?channel_id=<id>
// (o feed devolve no máximo 15 vídeos; ver src/ingest/youtube-rss.ts).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface YoutubeChannel {
  slug: string;
  name: string;
  handle: string;
  channel_id: string;
  category: string;
  active: boolean;
}

/** IDs de canal do YouTube: "UC" + 22 caracteres [A-Za-z0-9_-]. */
export const YOUTUBE_CHANNEL_ID_RE = /^UC[0-9A-Za-z_-]{22}$/;

export function youtubeChannelsPath(): string {
  if (process.env.YOUTUBE_CHANNELS_PATH) return process.env.YOUTUBE_CHANNELS_PATH;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  return path.join(root, 'config', 'youtube.channels.json');
}

/** URL do RSS público de um canal (feed oficial do YouTube). */
export function youtubeFeedUrl(channelId: string): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
}

/**
 * Carrega os canais de config/youtube.channels.json, validando cada
 * um (slug, nome e channel_id obrigatórios; channel_id no formato
 * UC + 22 chars). Devolve só os canais ativos por padrão; com
 * `activeOnly: false`, devolve todos (para testes/auditoria).
 */
export function loadYoutubeChannels(
  channelsPath: string = youtubeChannelsPath(),
  opts: { activeOnly?: boolean } = {},
): YoutubeChannel[] {
  const raw = readFileSync(channelsPath, 'utf8');
  const doc = JSON.parse(raw) as { channels?: YoutubeChannel[] };
  const channels = doc.channels ?? [];
  for (const ch of channels) {
    if (!ch.slug || !ch.name || !ch.channel_id) {
      throw new Error(`Canal do YouTube inválido em ${channelsPath}: ${JSON.stringify(ch)}`);
    }
    if (!YOUTUBE_CHANNEL_ID_RE.test(ch.channel_id)) {
      throw new Error(
        `channel_id inválido para ${ch.slug} em ${channelsPath}: ${ch.channel_id} (esperado UC + 22 caracteres)`,
      );
    }
  }
  const activeOnly = opts.activeOnly ?? true;
  return activeOnly ? channels.filter((c) => c.active) : channels;
}
