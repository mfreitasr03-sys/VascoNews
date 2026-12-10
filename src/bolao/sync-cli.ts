// bolao/sync-cli.ts — roda a sincronização do Bolão (B2.1, FERJ)
// pela linha de comando.
//
// Uso:
//   npm run bolao:sync            # sincroniza o Carioca 2027 (envs)
//   npm run bolao:sync -- --force # re-busca resultados já sincronizados
//
// A fonte é a FERJ (Central de Jogos, sem chave, sem login) — ver
// src/bolao/sync-ferj.ts e docs/DECISOES.md (B2.1). A API-Football
// (B2) não é mais usada pelo sync: nenhuma chave é necessária. A
// saída é o resumo JSON da rodada (o mesmo do POST /bolao/admin/sync
// + GET /bolao/admin/sync/status).

import 'dotenv/config';
import { getPool, closePool } from '../db.js';
import { loadConfig } from '../config.js';
import { syncBolaoFerj } from './sync-ferj.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  const force = process.argv.includes('--force');
  try {
    const summary = await syncBolaoFerj(pool, { force });
    console.log(JSON.stringify(summary, null, 2));
    await closePool();
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'bolao_sync_error', err: String(err) }));
    await closePool();
    process.exit(1);
  }
}

main();
