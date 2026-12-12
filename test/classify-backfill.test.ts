// classify-backfill.test.ts — teste de integração REAL contra o Postgres
// local (mesmo padrão de test/ai-cache.test.ts, sem mock).
//
// Backfill de classificação idempotente (PR A): classifyUnscored só
// classifica artigos sem article_scores (ou com conteúdo mudado). Rodar
// duas vezes seguidas: a 2ª classifica 0 e não cria nenhuma linha nova
// em article_scores. Se o banco não estiver acessível, o bloco é pulado
// com aviso (o skip aparece no relatório do vitest).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { classifyUnscored } from '../src/intelligence/run.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`classify-backfill.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe.skipIf(!dbAvailable)('backfill de classificação idempotente (Postgres real)', () => {
  let pool: pg.Pool;

  async function countScores(): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM article_scores',
    );
    return Number(rows[0].n);
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    // A asserção de coerência lê article_scores.needs_review: garante a
    // migration 003 aplicada (idempotente; o outro teste de DB faz o mesmo).
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '003_needs_review.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('2ª execução seguida classifica 0 e não cria linhas novas', async () => {
    const before = await countScores();
    const first = await classifyUnscored(pool);
    expect(first.classified).toBeGreaterThanOrEqual(0);
    const afterFirst = await countScores();
    const second = await classifyUnscored(pool);
    const afterSecond = await countScores();
    expect(second.classified).toBe(0);
    expect(afterSecond).toBe(afterFirst);
    expect(afterFirst).toBeGreaterThanOrEqual(before);
    // Sem LLM no ambiente de teste: só regras, custo zero.
    expect(second.llmCalls).toBe(0);
    expect(second.spentUsd).toBe(0);
  });

  it('artigos classificados têm needsReview coerente com o score', async () => {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM article_scores
        WHERE needs_review <> (relevance_score BETWEEN 30 AND 49)`,
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});
