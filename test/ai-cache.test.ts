// ai-cache.test.ts — teste de integração REAL contra o Postgres local
// (o mesmo banco da verificação: vasco_news, usuário vasco, porta 5432).
//
// Não usa mock: aplica a migration 002 (idempotente), grava e lê de
// ai_cache e article_scores de verdade e limpa tudo no finally.
// Fixture PRÓPRIA (fonte + artigo criados no beforeAll e apagados no
// afterAll): a versão anterior pegava "o artigo mais recente do
// banco" — quebrava em banco virgem (migrate+seed, sem artigos:
// "banco sem artigos para o teste") e mutava um artigo real/comparti-
// lhado com outros arquivos em paralelo. Se o banco não estiver
// acessível, o bloco é pulado com aviso (não falha silenciosamente:
// o skip aparece no relatório do vitest).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import {
  getCached,
  putCached,
  spentTodayUsd,
  upsertScore,
  replaceArticleCategories,
  getExistingScore,
} from '../src/intelligence/store.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`ai-cache.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe.skipIf(!dbAvailable)('ai_cache + article_scores (Postgres real)', () => {
  let pool: pg.Pool;
  let articleId: string;
  let sourceId: string;
  // CHAR(64) no Postgres completa com espaços: o hash de teste precisa ter
  // 64 caracteres, como um sha256 real, para a comparação ser exata.
  const testHash = createHash('sha256').update(`test-etapa2-${Date.now()}`).digest('hex');
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const testSourceSlug = `teste-ai-cache-${stamp}`;
  const testArticleUrl = `https://exemplo-teste.invalid/ai-cache-${stamp}`;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '002_intelligence.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
    // Categorias usadas pelo teste: garantidas aqui para o banco
    // virgem (migrate sem seed já as cria via 001/002; o INSERT é
    // no-op nesse caso e cobre um banco só com a 002 aplicada).
    await queryWithDeadlockRetry(pool,
      `INSERT INTO categories (slug, name) VALUES ('jogo', 'Jogo'), ('base', 'Base')
       ON CONFLICT (slug) DO NOTHING`,
    );
    const src = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ($1, 'Fonte de teste (ai-cache)', 'rss',
               'https://exemplo-teste.invalid/feed/', 'https://exemplo-teste.invalid/', false)
       RETURNING id`,
      [testSourceSlug],
    );
    sourceId = src.rows[0].id;
    const art = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO articles (source_id, url, url_hash, title, excerpt, title_norm, published_at)
       VALUES ($1, $2, $3, 'Artigo de teste ai-cache', 'Trecho de teste.',
               'artigo de teste ai-cache', now())
       RETURNING id`,
      [sourceId, testArticleUrl, createHash('sha256').update(testArticleUrl).digest('hex')],
    );
    articleId = art.rows[0].id;
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM ai_cache WHERE content_hash = $1', [testHash]);
    // A cascata apaga article_scores e article_categories do artigo.
    if (articleId) await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = $1', [articleId]);
    if (sourceId) await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = $1', [sourceId]);
    await pool.end();
  });

  it('putCached/getCached: grava e lê por hash (não reprocessa)', async () => {
    const before = await getCached(pool, 'classify', testHash);
    expect(before).toBeNull();
    await putCached(
      pool,
      'classify',
      testHash,
      { relevance: 90, primaryCategory: 'jogo' },
      'claude-haiku-5-5',
      1000,
      100,
      0.00015,
    );
    const after = await getCached(pool, 'classify', testHash);
    expect(after?.model).toBe('claude-haiku-5-5');
    expect(after?.payload).toEqual({ relevance: 90, primaryCategory: 'jogo' });
    expect(after?.cost_usd).toBeCloseTo(0.00015, 6);
  });

  it('segundo put com mesmo hash sobrescreve (ON CONFLICT), sem duplicar', async () => {
    await putCached(pool, 'classify', testHash, { relevance: 10 }, 'mock', 0, 0, 0);
    const { rows } = await queryWithDeadlockRetry(pool,
      'SELECT COUNT(*) AS n FROM ai_cache WHERE kind = $1 AND content_hash = $2',
      ['classify', testHash],
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it('spentTodayUsd retorna número (soma do custo real do dia)', async () => {
    const spent = await spentTodayUsd(pool);
    expect(typeof spent).toBe('number');
    expect(spent).toBeGreaterThanOrEqual(0);
  });

  it('upsertScore grava, espelha relevance_score em articles e getExistingScore lê', async () => {
    await upsertScore(pool, {
      article_id: articleId,
      relevance_score: 90,
      relevance_method: 'rules',
      relevance_signals: ['title:vasco'],
      primary_category: 'jogo',
      secondary_categories: ['base'],
      summary: 'Resumo de teste.',
      content_hash: testHash,
    });
    const existing = await getExistingScore(pool, articleId);
    expect(existing?.content_hash).toBe(testHash);
    const { rows } = await queryWithDeadlockRetry<{ relevance_score: string }>(pool,
      'SELECT relevance_score FROM articles WHERE id = $1',
      [articleId],
    );
    expect(Number(rows[0].relevance_score)).toBeCloseTo(0.9, 4);
  });

  it('replaceArticleCategories substitui pelas classificadas', async () => {
    await replaceArticleCategories(pool, articleId, 'jogo', ['base']);
    const { rows } = await queryWithDeadlockRetry<{ slug: string }>(pool,
      `SELECT c.slug FROM article_categories ac
         JOIN categories c ON c.id = ac.category_id
        WHERE ac.article_id = $1 ORDER BY c.slug`,
      [articleId],
    );
    expect(rows.map((r) => r.slug)).toEqual(['base', 'jogo']);
  });
});
