// lock.ts — lease da ingestão (migration 004), extraído de src/server.ts
// (PR E: o backfill pós-listen usa a MESMA trava, então o código vive
// aqui e os dois chamadores — POST /ingest e backfill — importam dele).
//
// Trava contra execução dupla: LEASE na tabela ingest_lock (uma única
// linha id = 1, com run_id + locked_until). A aquisição é UM statement
// atômico — UPDATE ... WHERE locked_until IS NULL OR locked_until <
// now() — sem transação aberta e sem conexão retida: o lease é dado
// confirmado no banco, visível a todas as instâncias. No fim, liberação
// explícita (UPDATE ... WHERE run_id = o meu, para nunca soltar o lease
// de outro dono); se o processo morrer sem liberar, o lease expira
// sozinho em INGEST_LOCK_LEASE_SECONDS (padrão 600s) e a próxima rodada
// assume. `now()` é o relógio do Postgres nas duas pontas (aquisição e
// expiração), então não há skew relógio app/banco.
//
// POR QUE LEASE, E NÃO TRANSAÇÃO ABERTA OU ADVISORY LOCK: ver o comentário
// longo em src/server.ts (handler de /ingest) e docs/DECISOES.md —
// transação aberta retém conexão em "idle in transaction" e pode ser
// abortada silenciosamente por idle_in_transaction_session_timeout; o
// advisory lock de sessão não é seguro no pooler em modo transação
// (porta 6543, provado contra PgBouncer 1.24.1 local).

import type pg from 'pg';

// Id da única linha da trava em ingest_lock (migration 004).
export const INGEST_LOCK_ID = 1;

// Validade do lease em segundos (env INGEST_LOCK_LEASE_SECONDS, padrão
// 600 = 10 min). Margem ~5x sobre a rodada mais longa medida (~121s):
// uma rodada lenta nunca deveria ver o lease expirar no meio; se
// expirar, uma segunda rodada pode começar — o dedup (ON CONFLICT) torna
// a ingestão dupla benigna, e o caso fica registrado no log/decisão.
export function ingestLockLeaseSeconds(): number {
  const raw = Number.parseInt(process.env.INGEST_LOCK_LEASE_SECONDS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 600;
}

export interface IngestLockHolder {
  run_id: string | null;
  started_at: string | null;
  locked_until: string | null;
}

export type LockAcquireResult =
  | { acquired: true }
  | { acquired: false; holder: IngestLockHolder | null };

/**
 * Tenta o lease da ingestão: UM UPDATE atômico (sem transação aberta).
 * A condição `locked_until IS NULL OR locked_until < now()` faz a
 * aquisição e a retomada de lease expirado no mesmo statement — duas
 * aquisições simultâneas não conseguem ganhar a mesma linha (o UPDATE
 * é atômico por linha). Se a linha da trava não existir (migration 004
 * não aplicada), o UPDATE afeta 0 linhas e o SELECT do dono volta
 * vazio: lança erro em vez de fingir que travou.
 */
export async function tryAcquireIngestLock(
  pool: pg.Pool,
  runId: string,
): Promise<LockAcquireResult> {
  const leaseSeconds = ingestLockLeaseSeconds();
  const acquired = await pool.query<{ id: number }>(
    `UPDATE ingest_lock
        SET run_id = $1, started_at = now(),
            locked_until = now() + ($2 || ' seconds')::interval,
            updated_at = now()
      WHERE id = $3 AND (locked_until IS NULL OR locked_until < now())
      RETURNING id`,
    [runId, String(leaseSeconds), INGEST_LOCK_ID],
  );
  if ((acquired.rowCount ?? 0) > 0) return { acquired: true };
  const { rows } = await pool.query<IngestLockHolder>(
    'SELECT run_id, started_at, locked_until FROM ingest_lock WHERE id = $1',
    [INGEST_LOCK_ID],
  );
  if (rows.length === 0) {
    throw new Error('ingest_lock sem linha 1: rode a migration 004');
  }
  return { acquired: false, holder: rows[0] };
}

/**
 * Libera o lease — só se eu ainda for o dono (WHERE run_id = $1): se
 * o meu lease expirou e outro dono assumiu, não toco no lease dele.
 * Erro na liberação só é logado (nunca lança): o chamador já está no
 * finally da rodada/backfill.
 */
export async function releaseIngestLock(pool: pg.Pool, runId: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE ingest_lock
          SET run_id = NULL, started_at = NULL, locked_until = NULL,
              updated_at = now()
        WHERE id = $1 AND run_id = $2`,
      [INGEST_LOCK_ID, runId],
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'ingest_lock_release_error',
        run_id: runId,
        err: String(err),
      }),
    );
  }
}
