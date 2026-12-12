import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { storeVideo, type NormalizedVideo } from '../src/ingest/youtube-rss.js';
import { classifyUnscoredVideos } from '../src/intelligence/videos.js';
import { runRetention } from '../src/ingest/retention.js';

// Integração REAL contra o Postgres local (mesmo padrão de
// test/ai-cache.test.ts). Cria vídeos de teste com channel_slug
// 'test-canal' e limpa tudo no afterAll — não toca nos artigos nem
// nos vídeos reais da ingestão.

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

const TEST_CHANNEL_ID = 'UCaaaaaaaaaaaaaaaaaaaaaa';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`videos.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

function makeVideo(videoId: string, title: string, publishedAt: Date | null): NormalizedVideo {
  return {
    videoId,
    channelId: TEST_CHANNEL_ID,
    channelSlug: 'test-canal',
    channelName: 'Canal de Teste',
    title,
    description: 'Descrição de teste.',
    thumbnailUrl: `https://i3.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    publishedAt,
  };
}

describe.skipIf(!dbAvailable)('videos (Postgres real)', () => {
  let pool: pg.Pool;
  const now = new Date();
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '006_videos.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
    await queryWithDeadlockRetry(pool, `DELETE FROM videos WHERE channel_slug = 'test-canal'`);
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, `DELETE FROM videos WHERE channel_slug = 'test-canal'`);
    await pool.end();
  });

  it('storeVideo: insere, duplica por video_id e corta too_old', async () => {
    const vasco = makeVideo('VASCO000001', 'Vasco vence o clássico com gol de Coutinho', now);
    const first = await storeVideo(pool, vasco, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
    expect(first.status).toBe('inserted');
    expect(first.id).toBeTruthy();
    const second = await storeVideo(pool, vasco, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
    expect(second.status).toBe('dup');
    const antigo = makeVideo('OLD00000001', 'Vasco venceu há 40 dias', old);
    const tooOld = await storeVideo(
      pool,
      antigo,
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    );
    expect(tooOld.status).toBe('too_old');
    const { rows } = await queryWithDeadlockRetry<{ count: string }>(pool,
      `SELECT COUNT(*) AS count FROM videos WHERE channel_slug = 'test-canal'`,
    );
    expect(Number(rows[0].count)).toBe(1);
  });

  it('classifyUnscoredVideos: Vasco pontua alto, off-topic pontua 0; 2ª vez pula tudo', async () => {
    const offTopic = makeVideo(
      'OFFTOPIC001',
      'Flamengo vence o clássico no Maracanã',
      now,
    );
    await storeVideo(pool, offTopic, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
    const first = await classifyUnscoredVideos(pool);
    expect(first.total).toBeGreaterThanOrEqual(2);
    expect(first.classified).toBeGreaterThanOrEqual(2);

    const { rows } = await queryWithDeadlockRetry<{
      video_id: string;
      relevance_score: number;
      primary_category: string;
      relevance_method: string;
    }>(pool,
      `SELECT v.video_id, vs.relevance_score, vs.primary_category, vs.relevance_method
         FROM videos v JOIN video_scores vs ON vs.video_id = v.id
        WHERE v.channel_slug = 'test-canal'`,
    );
    const byId = new Map(rows.map((r) => [r.video_id, r]));
    const vasco = byId.get('VASCO000001')!;
    expect(vasco.relevance_score).toBeGreaterThanOrEqual(50);
    expect(vasco.relevance_method).toBe('rules');
    const off = byId.get('OFFTOPIC001')!;
    expect(off.relevance_score).toBe(0);
    expect(off.primary_category).toBe('outros');

    const second = await classifyUnscoredVideos(pool);
    expect(second.classified).toBe(0);
    expect(second.skipped).toBeGreaterThanOrEqual(2);
  });

  it('retenção: vídeo com 40 dias sai com o score; sem published_at fica', async () => {
    const { rows: oldRows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO videos (video_id, channel_id, channel_slug, channel_name, title, description, url, published_at)
       VALUES ('OLDRET00001', $1, 'test-canal', 'Canal de Teste', 'Vasco venceu há 40 dias', '', 'https://www.youtube.com/watch?v=OLDRET00001', $2)
       RETURNING id`,
      [TEST_CHANNEL_ID, old],
    );
    await queryWithDeadlockRetry(pool,
      `INSERT INTO video_scores (video_id, relevance_score, relevance_method, primary_category, summary, content_hash)
       VALUES ($1, 80, 'rules', 'jogo', 'resumo', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')`,
      [oldRows[0].id],
    );
    const { rows: nullRows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO videos (video_id, channel_id, channel_slug, channel_name, title, description, url, published_at)
       VALUES ('NULLDATE001', $1, 'test-canal', 'Canal de Teste', 'Vasco sem data', '', 'https://www.youtube.com/watch?v=NULLDATE001', NULL)
       RETURNING id`,
      [TEST_CHANNEL_ID],
    );
    void nullRows;
    const result = await runRetention(pool, 30);
    expect(result.deletedVideos).toBeGreaterThanOrEqual(1);
    expect(result.deletedVideoScores).toBeGreaterThanOrEqual(1);
    const { rows: gone } = await queryWithDeadlockRetry(pool,
      `SELECT 1 FROM videos WHERE video_id = 'OLDRET00001'`,
    );
    expect(gone).toHaveLength(0);
    const { rows: kept } = await queryWithDeadlockRetry(pool,
      `SELECT 1 FROM videos WHERE video_id = 'NULLDATE001'`,
    );
    expect(kept).toHaveLength(1);
  });
});
