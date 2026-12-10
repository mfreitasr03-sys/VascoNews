// bolao/score-cli.ts — apuração dos palpites do Bolão (B4) pela
// linha de comando.
//
// Uso:
//   npm run bolao:score -- --match <uuid> [--force]    # apura um jogo
//   npm run bolao:score -- --edition <uuid> [--force]  # apura todos os jogos
//                                                        # finalizados da edição
//
//   --force: correção de resultado (follow-up da B4). Sem --force,
//   re-apurar não muda nada (already_scored). Com --force, a
//   apuração recalcula os pontos a partir do resultado ATUAL do
//   jogo, atualiza bolao_scoring e registra o ajuste em
//   bolao_points_history como lançamento novo (o original nunca é
//   reescrito) — ver src/bolao/score.ts.
//
// A apuração é função + CLI (ver src/bolao/score.ts). O gatilho
// automático existe desde a B5: o sync da FERJ apura ao fim da
// rodada (ver src/bolao/sync-ferj.ts, fase 6) — o CLI continua
// existindo para apuração manual (ex.: edição aberta depois do
// resultado, ou re-apuração fora do sync). A saída é o resumo JSON
// da apuração. Apuração SÓ em edição 'open' ou 'closed': --match
// de jogo em edição 'draft' devolve ok: false (sem escrita).
//
// Códigos de saída (comportamento real): 0 quando a apuração roda
// e apura (--match com ok: true; --edition sempre que a edição
// existe, mesmo sem jogos para apurar); 1 em erro de argumento,
// jogo/edição inexistente, jogo sem resultado registrado (--match
// com ok: false), edição 'draft' (B5 — a apuração só vale em edição
// aberta ou fechada) ou falha de banco.

import 'dotenv/config';
import { getPool, closePool } from '../db.js';
import { loadConfig } from '../config.js';
import { scoreBolaoMatch, scoreBolaoEdition } from './score.js';

// Apuração SÓ em edição 'open' ou 'closed' (B5): a trava do CLI
// (o outro ponto de entrada é o gatilho do sync — ver
// src/bolao/sync-ferj.ts, fase 6). Edição 'draft' não vale ponto:
// --match devolve ok: false e exit 1, --edition idem. A função
// scoreBolaoMatch em si não trava por status (motor de baixo nível
// — ver src/bolao/score.ts).
async function editionStatusForMatch(
  pool: import('pg').Pool,
  matchId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ status: string }>(
    `SELECT e.status FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE m.id = $1`,
    [matchId],
  );
  return rows[0]?.status ?? null;
}

async function editionStatus(
  pool: import('pg').Pool,
  editionId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ status: string }>(
    'SELECT status FROM bolao_editions WHERE id = $1',
    [editionId],
  );
  return rows[0]?.status ?? null;
}

function draftRefusal(
  kind: 'match' | 'edition',
  id: string,
): { ok: boolean; reason: string } {
  return {
    ok: false,
    reason: `edicao em preparacao (draft) — abra a edicao para apurar (${kind} ${id})`,
  };
}

function usageError(message: string): never {
  console.error(
    JSON.stringify({
      msg: 'bolao_score_usage',
      error: message,
      usage: 'npm run bolao:score -- [--force] --match <uuid> | --edition <uuid>',
    }),
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const matchIndex = args.indexOf('--match');
  const editionIndex = args.indexOf('--edition');
  if (matchIndex === -1 && editionIndex === -1) {
    usageError('informe --match <uuid> ou --edition <uuid>');
  }
  if (matchIndex !== -1 && editionIndex !== -1) {
    usageError('informe --match OU --edition, nao os dois');
  }
  const valueIndex = matchIndex !== -1 ? matchIndex + 1 : editionIndex + 1;
  const value = args[valueIndex];
  if (!value || value.startsWith('--')) {
    usageError('uuid obrigatorio apos --match/--edition');
  }
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  try {
    if (matchIndex !== -1) {
      const status = await editionStatusForMatch(pool, value);
      if (status === 'draft') {
        console.log(JSON.stringify({ ...draftRefusal('match', value), match_id: value }, null, 2));
        await closePool();
        process.exit(1);
      }
      const summary = await scoreBolaoMatch(pool, value, new Date(), { force });
      console.log(JSON.stringify(summary, null, 2));
      await closePool();
      process.exit(summary.ok ? 0 : 1);
    }
    const status = await editionStatus(pool, value);
    if (status === 'draft') {
      console.log(JSON.stringify({ ...draftRefusal('edition', value), edition_id: value }, null, 2));
      await closePool();
      process.exit(1);
    }
    const summary = await scoreBolaoEdition(pool, value, new Date(), { force });
    console.log(JSON.stringify(summary, null, 2));
    await closePool();
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'bolao_score_error', err: String(err) }));
    await closePool();
    process.exit(1);
  }
}

main();
