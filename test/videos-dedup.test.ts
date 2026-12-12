// videos-dedup.test.ts — dedup de vídeos por título (re-upload).
// Teste de integração REAL contra o Postgres local (mesmo padrão de
// test/backfill.test.ts). Se o banco não estiver acessível, o bloco de
// banco é pulado com aviso; os testes puros de isSameTitleWithinWindow
// rodam sempre.
//
// O que é pinado aqui:
//   (a) re-upload (mesmo canal + mesmo título dentro de 72h) é pulado
//       como dup_title e só o primeiro fica;
//   (b) mesmo título após 72h entra; (c) mesmo título em outro canal
//       entra; (d) título diferente entra;
//   (e) a normalização (acento/maiúscula/espaço/pontuação) não deixa
//       o re-upload passar com o título "disfarçado";
//   (f) sem data nos dois: duplicado; um com data e outro sem: entra;
//   (g) migration 008, com o par conhecido de produção
//       (V2czhcK7pZo 03:10:44Z e 7aILLqsxpjQ 03:27:54Z), apaga o mais
//       novo e mantém o mais antigo — e a 2ª aplicação não apaga nada.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import {
  storeVideo,
  isSameTitleWithinWindow,
  VIDEO_TITLE_DEDUP_WINDOW_HOURS,
  type NormalizedVideo,
} from '../src/ingest/youtube-rss.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

const CUTOFF = new Date('2000-01-01T00:00:00.000Z');

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`videos-dedup.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe('isSameTitleWithinWindow (puro, sem banco)', () => {
  const t0 = new Date('2026-12-08T03:10:44.000Z');
  const t17min = new Date('2026-12-08T03:27:54.000Z');
  const t73h = new Date('2026-12-11T04:10:44.000Z');

  it('janela é 72h', () => {
    expect(VIDEO_TITLE_DEDUP_WINDOW_HOURS).toBe(72);
  });

  it('mesmo título dentro de 72h é duplicado', () => {
    expect(
      isSameTitleWithinWindow(
        'A CONSTRUÇÃO DO VASCO PARA 2027',
        t0,
        'A CONSTRUÇÃO DO VASCO PARA 2027',
        t17min,
      ),
    ).toBe(true);
  });

  it('mesmo título após 72h não é duplicado', () => {
    expect(
      isSameTitleWithinWindow('A CONSTRUÇÃO DO VASCO PARA 2027', t0, 'A CONSTRUÇÃO DO VASCO PARA 2027', t73h),
    ).toBe(false);
  });

  it('título diferente não é duplicado, mesmo dentro da janela', () => {
    expect(
      isSameTitleWithinWindow('Vasco vence o clássico', t0, 'Vasco perde o clássico', t17min),
    ).toBe(false);
  });

  it('normalização: acento, maiúscula, espaços e pontuação não disfarçam', () => {
    expect(
      isSameTitleWithinWindow(
        'A CONSTRUÇÃO DO VASCO PARA 2027',
        t0,
        'a   construção  do   vasco  para  2027!',
        t17min,
      ),
    ).toBe(true);
  });

  it('sem data nos dois é duplicado; um com data e outro sem não é', () => {
    expect(
      isSameTitleWithinWindow('Título X', null, 'Título X', null),
    ).toBe(true);
    expect(
      isSameTitleWithinWindow('Título X', t0, 'Título X', null),
    ).toBe(false);
    expect(
      isSameTitleWithinWindow('Título X', null, 'Título X', t0),
    ).toBe(false);
  });
});

describe.skipIf(!dbAvailable)('dedup por título (Postgres real)', () => {
  let pool: pg.Pool;
  const testIds: string[] = [];

  function makeVideo(
    videoId: string,
    title: string,
    publishedAt: Date | null,
    channelSlug = 'test-dedup',
  ): NormalizedVideo {
    return {
      videoId,
      channelId: 'UCtestdedup00000000001',
      channelSlug,
      channelName: 'Canal Teste Dedup',
      title,
      description: 'Descrição de teste.',
      thumbnailUrl: `https://i3.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      publishedAt,
    };
  }

  async function countVideos(videoIds: string[]): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM videos WHERE video_id = ANY($1)',
      [videoIds],
    );
    return Number(rows[0].n);
  }

  async function remainingVideoId(videoIds: string[]): Promise<string | null> {
    const { rows } = await queryWithDeadlockRetry<{ video_id: string }>(pool,
      'SELECT video_id FROM videos WHERE video_id = ANY($1) ORDER BY published_at ASC NULLS LAST',
      [videoIds],
    );
    return rows[0]?.video_id ?? null;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    // Aplica as migrations 001–008 (idempotentes), como src/migrate.ts.
    // Corrida conhecida: outros arquivos de teste aplicam as mesmas
    // migrations em paralelo no beforeAll deles; dois CREATE TABLE
    // IF NOT EXISTS simultâneos podem colidir no tipo composto da
    // tabela (duplicate key em pg_type_typname_nsp_index) — é corrida
    // de DDL, não erro da migration. Nesse caso específico, tenta de
    // novo (as migrations são idempotentes); qualquer outro erro falha
    // direto, sem retry.
    const dir = path.resolve(process.cwd(), 'db', 'migrations');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = readFileSync(path.join(dir, file), 'utf8');
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await queryWithDeadlockRetry(pool, sql);
          break;
        } catch (err) {
          const msg = String(err);
          const isRace =
            msg.includes('pg_type_typname_nsp_index') && attempt < 2;
          if (!isRace) throw err;
          await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
        }
      }
    }
  });

  afterAll(async () => {
    if (testIds.length > 0) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM videos WHERE video_id = ANY($1)', [testIds]);
    }
    await pool.end();
  });

  it('(a) re-upload dentro de 72h é dup_title e só o primeiro fica', async () => {
    const ids = ['DEDUPA00001', 'DEDUPA00002'];
    testIds.push(...ids);
    const first = makeVideo(ids[0], 'A CONSTRUÇÃO DO VASCO PARA 2027', new Date('2026-12-08T03:10:44.000Z'));
    const second = makeVideo(ids[1], 'A CONSTRUÇÃO DO VASCO PARA 2027', new Date('2026-12-08T03:27:54.000Z'));
    expect((await storeVideo(pool, first, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, second, CUTOFF)).status).toBe('dup_title');
    expect(await countVideos(ids)).toBe(1);
    expect(await remainingVideoId(ids)).toBe(ids[0]);
  });

  it('(b) mesmo título após 72h entra', async () => {
    const ids = ['DEDUPB00001', 'DEDUPB00002'];
    testIds.push(...ids);
    const first = makeVideo(ids[0], 'Live do Pedrosa de segunda', new Date('2026-12-08T03:10:44.000Z'));
    const second = makeVideo(ids[1], 'Live do Pedrosa de segunda', new Date('2026-12-11T04:10:44.000Z'));
    expect((await storeVideo(pool, first, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, second, CUTOFF)).status).toBe('inserted');
    expect(await countVideos(ids)).toBe(2);
  });

  it('(c) mesmo título em outro canal entra', async () => {
    const ids = ['DEDUPC00001', 'DEDUPC00002'];
    testIds.push(...ids);
    const first = makeVideo(ids[0], 'Café Vascaíno de hoje', new Date('2026-12-08T03:10:44.000Z'), 'test-dedup');
    const second = makeVideo(ids[1], 'Café Vascaíno de hoje', new Date('2026-12-08T03:27:54.000Z'), 'test-dedup-outro');
    expect((await storeVideo(pool, first, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, second, CUTOFF)).status).toBe('inserted');
    expect(await countVideos(ids)).toBe(2);
  });

  it('(d) título diferente no mesmo canal entra', async () => {
    const ids = ['DEDUPD00001', 'DEDUPD00002'];
    testIds.push(...ids);
    const first = makeVideo(ids[0], 'Vasco vence o clássico', new Date('2026-12-08T03:10:44.000Z'));
    const second = makeVideo(ids[1], 'Vasco perde o clássico', new Date('2026-12-08T03:27:54.000Z'));
    expect((await storeVideo(pool, first, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, second, CUTOFF)).status).toBe('inserted');
    expect(await countVideos(ids)).toBe(2);
  });

  it('(e) normalização não deixa o re-upload passar disfarçado', async () => {
    const ids = ['DEDUPE00001', 'DEDUPE00002'];
    testIds.push(...ids);
    const first = makeVideo(ids[0], 'A CONSTRUÇÃO DO VASCO PARA 2028', new Date('2026-12-08T03:10:44.000Z'));
    const second = makeVideo(ids[1], 'a   construção  do   vasco  para  2028!', new Date('2026-12-08T03:27:54.000Z'));
    expect((await storeVideo(pool, first, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, second, CUTOFF)).status).toBe('dup_title');
    expect(await countVideos(ids)).toBe(1);
  });

  it('(f) sem data nos dois é dup_title; um com data e outro sem entra', async () => {
    const ids = ['DEDUPF00001', 'DEDUPF00002', 'DEDUPF00003'];
    testIds.push(...ids);
    const noDateA = makeVideo(ids[0], 'Vídeo sem data', null);
    const noDateB = makeVideo(ids[1], 'Vídeo sem data', null);
    expect((await storeVideo(pool, noDateA, CUTOFF)).status).toBe('inserted');
    expect((await storeVideo(pool, noDateB, CUTOFF)).status).toBe('dup_title');
    const dated = makeVideo(ids[2], 'Vídeo sem data', new Date('2026-12-08T03:10:44.000Z'));
    expect((await storeVideo(pool, dated, CUTOFF)).status).toBe('inserted');
    expect(await countVideos(ids)).toBe(2);
  });

  it('(g) migration 008: par conhecido de produção some o mais novo; 2ª aplicação não apaga nada', async () => {
    const ids = ['V2czhcK7pZo', '7aILLqsxpjQ'];
    testIds.push(...ids);
    const title = 'A CONSTRUÇÃO DO VASCO PARA 2027 |  PARTICIPAÇÕES ESPECIAIS DE CAZÉ E FERNANDO CAMPOS!';
    // Insere direto por SQL, contornando a guarda (simula o estado
    // pré-correção, quando os dois entraram no banco).
    await queryWithDeadlockRetry(pool,
      `INSERT INTO videos (video_id, channel_id, channel_slug, channel_name, title, description, url, published_at)
       VALUES ($1, 'UCYso1FunnN8smnrhdcqpWbQ', 'canal-do-pedrosa', 'Canal do Pedrosa', $2, '', 'https://www.youtube.com/watch?v=' || $1, '2026-12-08T03:10:44.000Z')
       ON CONFLICT (video_id) DO NOTHING`,
      [ids[0], title],
    );
    await queryWithDeadlockRetry(pool,
      `INSERT INTO videos (video_id, channel_id, channel_slug, channel_name, title, description, url, published_at)
       VALUES ($1, 'UCYso1FunnN8smnrhdcqpWbQ', 'canal-do-pedrosa', 'Canal do Pedrosa', $2, '', 'https://www.youtube.com/watch?v=' || $1, '2026-12-08T03:27:54.000Z')
       ON CONFLICT (video_id) DO NOTHING`,
      [ids[1], title],
    );
    expect(await countVideos(ids)).toBe(2);
    const migration008 = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '008_videos_dedup_titulo.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration008);
    expect(await countVideos(ids)).toBe(1);
    expect(await remainingVideoId(ids)).toBe('V2czhcK7pZo');
    // Idempotente: 2ª aplicação não apaga nada e não dá erro.
    await queryWithDeadlockRetry(pool, migration008);
    expect(await countVideos(ids)).toBe(1);
    expect(await remainingVideoId(ids)).toBe('V2czhcK7pZo');
  });
});
