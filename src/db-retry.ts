// db-retry.ts — retry de deadlock (40P01) / falha de serialização
// (40001) compartilhado pelos caminhos de escrita e leitura que
// sofrem deadlock sob concorrência (follow-up das auditorias da
// PR #60, pedido do Marlon em 2026-12-11).
//
// Por que retry é a correção certa aqui: deadlock não é erro de
// lógica — é o Postgres escolhendo uma vítima entre duas transações
// que fecharam um ciclo de locks. A transação/statement abortado
// sofreu ROLLBACK inteiro, então repetir a MESMA operação é seguro
// e idempotente, desde que a unidade repetida seja atômica:
//   - transação explícita inteira (ex.: apuração do bolão,
//     retenção): repetir do BEGIN ao COMMIT;
//   - statement autocommit único (ex.: inserts da ingestão):
//     repetir o statement — nada parcial ficou gravado;
//   - leitura pura (ex.: ranking): repetir a consulta.
// NUNCA repetir um statement solto DENTRO de uma transação
// explícita: a transação já está abortada e os statements
// seguintes falhariam com 25P02 — nesse caso quem repete é a
// transação inteira, via withDeadlockRetry no nível de cima.
//
// Só 40P01/40001 repetem. Qualquer outro erro (23505, 23503,
// sintaxe, conexão) propaga na primeira tentativa, sem espera —
// retry não pode mascarar erro real nem mudar a semântica dos
// caminhos que já tratam esses códigos (ex.: 23505 = duplicata na
// ingestão).
//
// Backoff exponencial com jitter total ("full jitter"): a espera
// de cada tentativa é sorteada entre 0 e o teto da tentativa, que
// dobra a cada rodada até o teto máximo. Sem jitter, as duas
// vítimas de um deadlock repetem juntas, na mesma ordem, e podem
// fechar o mesmo ciclo de novo — foi assim que o retry antigo da
// apuração (3 tentativas, espera fixa de 100/200 ms, PR #58) se
// esgotou sob carga paralela extrema (auditoria da PR #60). Com
// jitter + mais tentativas, a probabilidade de esgotar cai a
// praticamente zero, e o custo no caminho feliz é zero (sem
// deadlock, nenhuma espera acontece).

import type pg from 'pg';

export interface DeadlockRetryOptions {
  /** Tentativas no total (inclui a primeira). Padrão: 8. */
  attempts?: number;
  /** Teto da espera da primeira repetição, em ms. Padrão: 50. */
  baseDelayMs?: number;
  /** Teto máximo de qualquer espera, em ms. Padrão: 2000. */
  maxDelayMs?: number;
  /** Injetável para teste; padrão: setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Injetável para teste; padrão: Math.random. */
  random?: () => number;
}

/** Tentativas curtas para leitura pura (mesmo padrão do ranking). */
export const READ_DEADLOCK_RETRY_OPTIONS: DeadlockRetryOptions = {
  attempts: 5,
  baseDelayMs: 25,
  maxDelayMs: 500,
};

const DEFAULT_ATTEMPTS = 8;
const DEFAULT_BASE_DELAY_MS = 50;
const DEFAULT_MAX_DELAY_MS = 2000;

/** true só para deadlock (40P01) e falha de serialização (40001). */
export function isDeadlockError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === '40P01' || code === '40001';
}

/**
 * Executa `fn` repetindo em deadlock/falha de serialização, com
 * backoff exponencial e jitter total. `fn` tem que ser uma unidade
 * atômica e idempotente ao repetir (transação inteira, statement
 * autocommit ou leitura) — ver o cabeçalho. Erro que não é
 * deadlock propaga na hora; esgotadas as tentativas, o último erro
 * de deadlock propaga.
 */
export async function withDeadlockRetry<T>(
  fn: () => Promise<T>,
  options: DeadlockRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isDeadlockError(err)) throw err;
      lastErr = err;
      if (attempt === attempts - 1) break;
      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await sleep(Math.floor(random() * ceiling));
    }
  }
  throw lastErr;
}

/**
 * `pool.query` com retry de deadlock, para statement AUTOCOMMIT
 * único (escrita ou leitura fora de transação explícita). Dentro
 * de uma transação explícita NÃO use: repita a transação inteira
 * com withDeadlockRetry.
 */
export async function queryWithDeadlockRetry<R extends pg.QueryResultRow = pg.QueryResultRow>(
  pool: pg.Pool,
  text: string,
  params?: unknown[],
  options?: DeadlockRetryOptions,
): Promise<pg.QueryResult<R>> {
  return withDeadlockRetry(() => pool.query<R>(text, params as never[]), options);
}
