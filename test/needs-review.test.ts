// needs-review.test.ts — teste de integração REAL contra o Postgres local
// (mesmo padrão de test/ai-cache.test.ts, sem mock).
//
// Migration 003: article_scores.needs_review, mantido por trigger —
// score 30–49 marca para revisão; 50 não; 29 não. O teste insere um
// artigo próprio (url_hash único) e o remove no afterAll, sem tocar nos
// artigos reais. Se o banco não estiver acessível, o bloco é pulado com
// aviso (o skip aparece no relatório do vitest).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { upsertScore } from '../src/intelligence/store.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`needs-review.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe.skipIf(!dbAvailable)('article_scores.needs_review (Postgres real)', () => {
  let pool: pg.Pool;
  let articleId: string;
  let sourceId: string;

  async function readFlag(): Promise<boolean> {
    const { rows } = await queryWithDeadlockRetry<{ needs_review: boolean }>(pool,
      'SELECT needs_review FROM article_scores WHERE article_id = $1',
      [articleId],
    );
    return rows[0].needs_review;
  }

  async function writeScore(score: number): Promise<void> {
    await upsertScore(pool, {
      article_id: articleId,
      relevance_score: score,
      relevance_method: 'rules',
      relevance_signals: [`teste:${score}`],
      primary_category: 'outros',
      secondary_categories: [],
      summary: 'Artigo de teste needs-review.',
      content_hash: createHash('sha256').update(`needs-review-${score}`).digest('hex'),
    });
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '003_needs_review.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
    // Fonte PRÓPRIA do teste (não depende do seed: banco virgem
    // migrate-only não tem fontes).
    const stamp = Date.now();
    const { rows: srcs } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ($1, 'Fonte de teste needs-review', 'rss',
               'https://exemplo-teste.invalid/feed/', 'https://exemplo-teste.invalid/', false)
       RETURNING id`,
      [`teste-needs-review-${stamp}`],
    );
    sourceId = srcs[0].id;
    const url = `https://exemplo.com/needs-review-${stamp}`;
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO articles
         (source_id, url, url_hash, title, excerpt, title_norm)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        srcs[0].id,
        url,
        createHash('sha256').update(url).digest('hex'),
        'Artigo de teste needs-review',
        'Trecho de teste.',
        'artigo de teste needs review',
      ],
    );
    articleId = rows[0].id;
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = $1', [articleId]);
    if (sourceId) await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = $1', [sourceId]);
    await pool.end();
  });

  it('score 35 fica marcado (dentro de 30–49)', async () => {
    await writeScore(35);
    expect(await readFlag()).toBe(true);
  });

  it('score 49 fica marcado (limite superior da banda)', async () => {
    await writeScore(49);
    expect(await readFlag()).toBe(true);
  });

  it('score 30 fica marcado (limite inferior da banda)', async () => {
    await writeScore(30);
    expect(await readFlag()).toBe(true);
  });

  it('score 50 NÃO fica marcado (corte do feed)', async () => {
    await writeScore(50);
    expect(await readFlag()).toBe(false);
  });

  it('score 29 NÃO fica marcado (abaixo da banda)', async () => {
    await writeScore(29);
    expect(await readFlag()).toBe(false);
  });

  it('score 0 NÃO fica marcado', async () => {
    await writeScore(0);
    expect(await readFlag()).toBe(false);
  });

  it('a flag acompanha UPDATE (35 → 50 desmarca)', async () => {
    await writeScore(35);
    expect(await readFlag()).toBe(true);
    await writeScore(50);
    expect(await readFlag()).toBe(false);
  });
});
