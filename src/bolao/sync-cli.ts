// bolao/sync-cli.ts — roda a sincronização do Bolão (B2) pela linha
// de comando, com o cliente REAL da API-Football.
//
// Uso:
//   npm run bolao:sync            # sincroniza o Carioca 2027 (envs)
//   npm run bolao:sync -- --force # re-busca resultados já sincronizados
//
// Requer API_FOOTBALL_KEY no ambiente (Render ou .env local — nunca
// no chat/repo). Sem a chave, sai com erro 503-equivalente e não
// escreve nada. A saída é o resumo JSON da rodada (o mesmo do
// POST /bolao/admin/sync + GET /bolao/admin/sync/status).

import 'dotenv/config';
import { getPool, closePool } from '../db.js';
import { loadConfig } from '../config.js';
import { syncBolaoEdition } from './sync.js';
import { ApiFootballNotConfigured } from './api-football.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  const force = process.argv.includes('--force');
  try {
    const summary = await syncBolaoEdition(pool, { force });
    console.log(JSON.stringify(summary, null, 2));
    await closePool();
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    if (err instanceof ApiFootballNotConfigured) {
      console.error(
        JSON.stringify({
          msg: 'bolao_sync_not_configured',
          error: err.message,
          hint: 'Defina API_FOOTBALL_KEY como variavel de ambiente (Render ou .env local) e rode novamente. A chave nunca vai no chat, no repo ou na PR.',
        }),
      );
      await closePool();
      process.exit(2);
    }
    console.error(JSON.stringify({ msg: 'bolao_sync_error', err: String(err) }));
    await closePool();
    process.exit(1);
  }
}

main();
