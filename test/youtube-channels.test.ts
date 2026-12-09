import { describe, it, expect } from 'vitest';
import { writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  loadYoutubeChannels,
  youtubeFeedUrl,
  YOUTUBE_CHANNEL_ID_RE,
} from '../src/ingest/youtube-channels.js';

describe('loadYoutubeChannels (config real)', () => {
  it('carrega os 4 canais verificados, todos ativos', () => {
    const channels = loadYoutubeChannels();
    expect(channels).toHaveLength(4);
    expect(channels.map((c) => c.slug)).toEqual([
      'canal-do-pedrosa',
      'vasco-tv',
      'fanatico-vascaino',
      'mario-coelho-vasco',
    ]);
  });

  it('channel_id exatos (verificados em 2026-12-09, nenhum inventado)', () => {
    const bySlug = new Map(loadYoutubeChannels().map((c) => [c.slug, c.channel_id]));
    expect(bySlug.get('canal-do-pedrosa')).toBe('UCYso1FunnN8smnrhdcqpWbQ');
    expect(bySlug.get('vasco-tv')).toBe('UCZD5qcen7lbLPFTjfvdLFcw');
    expect(bySlug.get('fanatico-vascaino')).toBe('UCmfCqii97QZdcQ6d5qyz4GA');
    expect(bySlug.get('mario-coelho-vasco')).toBe('UCUzrTcQHWjvIF_XYTstdlbw');
  });

  it('todos os IDs passam no formato UC + 22 caracteres', () => {
    for (const ch of loadYoutubeChannels()) {
      expect(YOUTUBE_CHANNEL_ID_RE.test(ch.channel_id)).toBe(true);
    }
  });
});

describe('youtubeFeedUrl', () => {
  it('monta o RSS público do canal', () => {
    expect(youtubeFeedUrl('UCYso1FunnN8smnrhdcqpWbQ')).toBe(
      'https://www.youtube.com/feeds/videos.xml?channel_id=UCYso1FunnN8smnrhdcqpWbQ',
    );
  });
});

describe('loadYoutubeChannels (validação)', () => {
  function writeTemp(doc: unknown): string {
    const file = path.join(os.tmpdir(), `yt-channels-${Date.now()}-${Math.random()}.json`);
    writeFileSync(file, JSON.stringify(doc));
    return file;
  }

  it('rejeita channel_id fora do formato', () => {
    const file = writeTemp({
      channels: [
        {
          slug: 'x',
          name: 'X',
          handle: '@x',
          channel_id: 'nao-e-um-id',
          category: 'outros',
          active: true,
        },
      ],
    });
    try {
      expect(() => loadYoutubeChannels(file)).toThrow('channel_id inválido');
    } finally {
      unlinkSync(file);
    }
  });

  it('rejeita canal sem slug/nome/channel_id', () => {
    const file = writeTemp({
      channels: [{ slug: 'x', name: '', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa', active: true }],
    });
    try {
      expect(() => loadYoutubeChannels(file)).toThrow('inválido');
    } finally {
      unlinkSync(file);
    }
  });

  it('activeOnly=false devolve também os inativos', () => {
    const file = writeTemp({
      channels: [
        {
          slug: 'ativo',
          name: 'Ativo',
          handle: '@ativo',
          channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
          category: 'outros',
          active: true,
        },
        {
          slug: 'inativo',
          name: 'Inativo',
          handle: '@inativo',
          channel_id: 'UCbbbbbbbbbbbbbbbbbbbbbb',
          category: 'outros',
          active: false,
        },
      ],
    });
    try {
      expect(loadYoutubeChannels(file)).toHaveLength(1);
      expect(loadYoutubeChannels(file, { activeOnly: false })).toHaveLength(2);
    } finally {
      unlinkSync(file);
    }
  });
});
