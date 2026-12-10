// bolao/score-cli.ts — apuração dos palpites do Bolão (B4) pela
// linha de comando.
//
// Uso:
//   npm run bolao:score -- --match <uuid>    # apura um jogo
//   npm run bolao:score -- --edition <uuid>  # apura todos os jogos
//                                              # finalizados da edição
//
// A apuração é função + CLI (ver src/bolao/score.ts): NÃO há
// gatilho automático dentro do sync nesta etapa — o gatilho (CLI
// manual, endpoint admin ou automático após o sync) é decisão de
// operação/B5 (ver docs/DECISOES.md). A saída é o resumo JSON da
// apuração. Saída 0 quando a apuração roda (mesmo sem jogos para
// apurar); saída 1 em erro de argumento, jogo/edição inexistente
// ou falha de banco.

import 'dotenv/config';
import { getPool, closePool } from '../db.js';
import { loadConfig } from '../config.js';
import { scoreBolaoMatch, scoreBolaoEdition } from './score.js';

function usageError(message: string): never {
  console.error(
    JSON.stringify({
      msg: 'bolao_score_usage',
      error: message,
      usage: 'npm run bolao:score -- --match <uuid> | --edition <uuid>',
    }),
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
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
      const summary = await scoreBolaoMatch(pool, value);
      console.log(JSON.stringify(summary, null, 2));
      await closePool();
      process.exit(summary.ok ? 0 : 1);
    }
    const summary = await scoreBolaoEdition(pool, value);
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
