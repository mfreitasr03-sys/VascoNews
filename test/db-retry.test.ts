// db-retry.test.ts — retry de deadlock (40P01) / serialização
// (40001) compartilhado (src/db-retry.ts), follow-up das auditorias
// da PR #60: o retry antigo da apuração (3 tentativas, espera fixa)
// se esgotou sob carga paralela extrema, e os caminhos de escrita
// da ingestão/cluster e a leitura do ranking não tinham retry.
//
// O que é pinado aqui:
//   (a) 40P01/40001 repetem até concluir; erro que não é deadlock
//       (ex.: 23505, que a ingestão trata como duplicata) propaga
//       na primeira tentativa, sem espera;
//   (b) esgotadas as tentativas, o último erro de deadlock
//       propaga (nada é engolido);
//   (c) backoff exponencial com jitter: a espera de cada tentativa
//       fica entre 0 e o teto que dobra até o máximo;
//   (d) queryWithDeadlockRetry repete statement autocommit e não
//       mascara 23505;
//   (e) integração: deadlock REAL entre duas transações que travam
//       as mesmas linhas em ordem inversa — as duas concluem, sem
//       erro vazando, e o estado final é consistente.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomInt } from 'node:crypto';
import pg from 'pg';
import {
  isDeadlockError,
  queryWithDeadlockRetry,
  withDeadlockRetry,
} from '../src/db-retry.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

function pgError(code: string): Error & { code: string } {
  return Object.assign(new Error(`erro ${code}`), { code });
}

const noSleep = async () => undefined;

describe('withDeadlockRetry — unidade', () => {
  it('(a) repete em 40P01 e 40001 até concluir', async () => {
    for (const code of ['40P01', '40001']) {
      let calls = 0;
      const result = await withDeadlockRetry(
        async () => {
          calls++;
          if (calls < 4) throw pgError(code);
          return 'ok';
        },
        { sleep: noSleep },
      );
      expect(result).toBe('ok');
      expect(calls).toBe(4);
    }
  });

  it('(a2) erro que não é deadlock propaga na primeira tentativa, sem espera', async () => {
    for (const err of [pgError('23505'), pgError('23503'), new Error('boom'), null]) {
      let calls = 0;
      let sleeps = 0;
      await expect(
        withDeadlockRetry(
          async () => {
            calls++;
            throw err;
          },
          {
            sleep: async () => {
              sleeps++;
            },
          },
        ),
      ).rejects.toBe(err);
      expect(calls).toBe(1);
      expect(sleeps).toBe(0);
    }
  });

  it('(b) esgotadas as tentativas, o último deadlock propaga', async () => {
    let calls = 0;
    await expect(
      withDeadlockRetry(
        async () => {
          calls++;
          throw pgError('40P01');
        },
        { attempts: 5, sleep: noSleep },
      ),
    ).rejects.toMatchObject({ code: '40P01' });
    expect(calls).toBe(5);
  });

  it('(c) backoff exponencial com jitter dentro do teto de cada tentativa', async () => {
    const waits: number[] = [];
    let calls = 0;
    await withDeadlockRetry(
      async () => {
        calls++;
        if (calls < 7) throw pgError('40P01');
        return 'ok';
      },
      {
        baseDelayMs: 50,
        maxDelayMs: 200,
        random: () => 0.999,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    // Tetos: 50, 100, 200, 200, 200, 200 — jitter sorteia abaixo do teto.
    expect(waits).toHaveLength(6);
    const ceilings = [50, 100, 200, 200, 200, 200];
    waits.forEach((wait, i) => {
      expect(wait).toBeGreaterThanOrEqual(0);
      expect(wait).toBeLessThanOrEqual(ceilings[i]);
    });
    // Com random perto de 1, a espera fica perto do teto (jitter total).
    expect(waits[0]).toBeGreaterThan(40);
  });

  it('(d) queryWithDeadlockRetry repete o statement e não mascara 23505', async () => {
    let calls = 0;
    const fakePool = {
      query: async () => {
        calls++;
        if (calls < 3) throw pgError('40P01');
        return { rows: [{ id: 'x' }], rowCount: 1 };
      },
    } as unknown as pg.Pool;
    const res = await queryWithDeadlockRetry(fakePool, 'INSERT ...', [], { sleep: noSleep });
    expect(res.rows).toEqual([{ id: 'x' }]);
    expect(calls).toBe(3);

    let dupCalls = 0;
    const dupPool = {
      query: async () => {
        dupCalls++;
        throw pgError('23505');
      },
    } as unknown as pg.Pool;
    await expect(
      queryWithDeadlockRetry(dupPool, 'INSERT ...', [], { sleep: noSleep }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(dupCalls).toBe(1);
  });

  it('isDeadlockError só aceita 40P01/40001', () => {
    expect(isDeadlockError(pgError('40P01'))).toBe(true);
    expect(isDeadlockError(pgError('40001'))).toBe(true);
    expect(isDeadlockError(pgError('23505'))).toBe(false);
    expect(isDeadlockError(new Error('deadlock detected'))).toBe(false);
    expect(isDeadlockError(null)).toBe(false);
    expect(isDeadlockError(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Integração com Postgres real: deadlock de verdade, ordem inversa.
// ---------------------------------------------------------------------------

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    console.warn(`db-retry.test: Postgres indisponivel (${String(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe.skipIf(!dbAvailable)('withDeadlockRetry — deadlock real no Postgres', () => {
  let pool: pg.Pool;
  // Linhas próprias por rodada: duas suítes no mesmo banco (carga
  // pesada) não colidem.
  const base = randomInt(1_000_000, 2_000_000_000);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    // CREATE TABLE IF NOT EXISTS pode colidir consigo mesmo em
    // rodadas paralelas — retry curto, mesmo padrão das migrations.
    for (let attempt = 0; ; attempt++) {
      try {
        await pool.query(
          'CREATE TABLE IF NOT EXISTS deadlock_retry_probe (id int PRIMARY KEY, v int NOT NULL)',
        );
        break;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if ((code === '40P01' || code === '23505' || code === '42P07') && attempt < 5) {
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    await pool.query('INSERT INTO deadlock_retry_probe (id, v) VALUES ($1, 0), ($2, 0)', [
      base,
      base + 1,
    ]);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM deadlock_retry_probe WHERE id IN ($1, $2)', [base, base + 1]);
    await pool.end();
  });

  it('(e) duas transações em ordem inversa concluem sem erro vazando', async () => {
    // Transação A trava base → base+1 (sem retry: se for a vítima,
    // repete na mão uma vez, como faria um chamador qualquer).
    // Transação B trava base+1 → base, envolvida no helper.
    // Os gates garantem o ciclo: cada uma segura a primeira linha
    // antes de pedir a segunda.
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const gateB = new Promise<void>((r) => (releaseB = r));
    let bAttempts = 0;

    async function txB(): Promise<void> {
      bAttempts++;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL deadlock_timeout = '100ms'");
        await client.query('UPDATE deadlock_retry_probe SET v = v + 10 WHERE id = $1', [
          base + 1,
        ]);
        if (bAttempts === 1) {
          releaseA();
          await gateB;
        }
        await client.query('UPDATE deadlock_retry_probe SET v = v + 10 WHERE id = $1', [base]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    async function txAOnce(): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL deadlock_timeout = '100ms'");
        await client.query('UPDATE deadlock_retry_probe SET v = v + 1 WHERE id = $1', [base]);
        await gateA;
        releaseB();
        await client.query('UPDATE deadlock_retry_probe SET v = v + 1 WHERE id = $1', [
          base + 1,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    const [a, b] = await Promise.allSettled([
      // A também repete via helper: o ponto do teste é que NENHUM
      // deadlock vaza para o chamador dos dois lados.
      withDeadlockRetry(txAOnce),
      withDeadlockRetry(txB),
    ]);
    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('fulfilled');

    // Estado final: cada transação somou exatamente uma vez em cada
    // linha (rollback inteiro da vítima, sem soma parcial/duplicada).
    const { rows } = await pool.query<{ id: number; v: number }>(
      'SELECT id, v FROM deadlock_retry_probe WHERE id IN ($1, $2) ORDER BY id',
      [base, base + 1],
    );
    expect(rows).toEqual([
      { id: base, v: 11 },
      { id: base + 1, v: 11 },
    ]);
  });
});
