// ingest-lock.test.ts — teste de integração REAL contra o Postgres local
// (mesmo padrão de test/needs-review.test.ts, sem mock).
//
// Lease da ingestão (migration 004): aquisição atômica por UPDATE ...
// WHERE locked_until IS NULL OR locked_until < now(), liberação só
// pelo dono (WHERE run_id), retomada de lease expirado. O SQL aqui
// replica o de src/server.ts para pinar a semântica — se o servidor
// mudar o SQL, este teste deve mudar junto. Se o banco não estiver
// acessível, o bloco é pulado com aviso.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`ingest-lock.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

// Mesmo UPDATE de aquisição de src/server.ts (lease 600s).
const ACQUIRE_SQL = `UPDATE ingest_lock
   SET run_id = $1, started_at = now(),
       locked_until = now() + ($2 || ' seconds')::interval,
       updated_at = now()
 WHERE id = 1 AND (locked_until IS NULL OR locked_until < now())
 RETURNING id`;

// Mesma liberação de src/server.ts (só o dono solta o próprio lease).
const RELEASE_SQL = `UPDATE ingest_lock
   SET run_id = NULL, started_at = NULL, locked_until = NULL,
       updated_at = now()
 WHERE id = 1 AND run_id = $1`;

describe.skipIf(!dbAvailable)('ingest_lock — lease (Postgres real)', () => {
  let pool: pg.Pool;

  async function holder(): Promise<{ run_id: string | null; locked_until: Date | null }> {
    const { rows } = await queryWithDeadlockRetry<{ run_id: string | null; locked_until: Date | null }>(pool,
      'SELECT run_id, locked_until FROM ingest_lock WHERE id = 1',
    );
    return rows[0];
  }

  async function acquire(runId: string): Promise<number> {
    const res = await queryWithDeadlockRetry(pool, ACQUIRE_SQL, [runId, '600']);
    return res.rowCount ?? 0;
  }

  async function release(runId: string): Promise<number> {
    const res = await queryWithDeadlockRetry(pool, RELEASE_SQL, [runId]);
    return res.rowCount ?? 0;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '004_ingest_lock.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
    // Garante a trava livre antes dos testes — SÓ se o lease já expirou.
    // Nunca rouba o lease de uma rodada real em curso (validade futura).
    await queryWithDeadlockRetry(pool,
      'UPDATE ingest_lock SET run_id = NULL, locked_until = NULL WHERE id = 1 AND locked_until < now()',
    );
  });

  afterAll(async () => {
    // Limpeza best-effort, só de lease expirado (os testes liberam o
    // próprio lease em finally; nunca roubar o de uma rodada real).
    await queryWithDeadlockRetry(pool,
      'UPDATE ingest_lock SET run_id = NULL, started_at = NULL, locked_until = NULL WHERE id = 1 AND locked_until < now()',
    );
    await pool.end();
  });

  it('migration 004 é idempotente: aplicar 2x deixa 1 linha', async () => {
    const migration = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '004_ingest_lock.sql'),
      'utf8',
    );
    await queryWithDeadlockRetry(pool, migration);
    await queryWithDeadlockRetry(pool, migration);
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM ingest_lock',
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it('primeira aquisição ganha o lease; segunda, com lease válido, ganha 0 linhas', async () => {
    const runA = randomUUID();
    const runB = randomUUID();
    try {
      expect(await acquire(runA)).toBe(1);
      expect((await holder()).run_id).toBe(runA);
      expect(await acquire(runB)).toBe(0);
      expect((await holder()).run_id).toBe(runA);
    } finally {
      await release(runA);
    }
    expect((await holder()).run_id).toBeNull();
  });

  it('liberação só pelo dono: run errado não solta o lease', async () => {
    const runA = randomUUID();
    const runB = randomUUID();
    try {
      expect(await acquire(runA)).toBe(1);
      expect(await release(runB)).toBe(0);
      expect((await holder()).run_id).toBe(runA);
      expect(await release(runA)).toBe(1);
      expect((await holder()).run_id).toBeNull();
    } finally {
      await release(runA);
    }
  });

  it('lease expirado pode ser assumido por outra rodada', async () => {
    const runA = randomUUID();
    const runB = randomUUID();
    try {
      expect(await acquire(runA)).toBe(1);
      // Simula o processo morto: o lease expirou (validade no passado).
      await queryWithDeadlockRetry(pool, "UPDATE ingest_lock SET locked_until = now() - interval '1 second' WHERE id = 1");
      expect(await acquire(runB)).toBe(1);
      expect((await holder()).run_id).toBe(runB);
    } finally {
      await release(runB);
      await release(runA);
    }
  });
});
