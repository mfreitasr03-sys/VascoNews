// migrate.ts — aplica as migrations de db/migrations/*.sql em ordem.
// Idempotente: cada migration usa IF NOT EXISTS / ON CONFLICT.
//
// Depois das migrations, rodam dois backfills, em TODO deploy (o
// startCommand do Render é `node dist/migrate.js && ...`):
//
//   1. backfill de CLASSIFICAÇÃO: artigos sem article_scores são
//      classificados (regras por padrão; LLM só com ANTHROPIC_API_KEY e
//      dentro do teto diário). Idempotente — a 2ª execução classifica 0.
//      Precisa rodar ANTES do backfill de clusters, porque o de clusters
//      só cria singletons para artigos acima do corte de relevância.
//   2. backfill de CLUSTERS de 1 (singletons), como na PR #5.
//
// Os dois pegam também os artigos ingeridos entre o merge da PR e o
// deploy, sem depender de execução manual. Se um backfill falhar, o
// deploy falha junto (o servidor também não funcionaria sem o banco).

import 'dotenv/config';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './db.js';
import { loadConfig } from './config.js';
import { loadIntelligenceConfig } from './intelligence/config.js';
import { classifyUnscored } from './intelligence/run.js';
import { backfillSingletonClusters } from './ingest/backfill-clusters.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    await pool.query(sql);
    console.log(JSON.stringify({ msg: 'migration_applied', file }));
  }
  const intel = loadIntelligenceConfig();
  console.log(JSON.stringify({ msg: 'classify_backfill_start' }));
  const classifyStats = await classifyUnscored(pool);
  console.log(JSON.stringify({ msg: 'classify_backfill_done', ...classifyStats }));
  const cutoff = intel.relevance.feed_cutoff;
  console.log(JSON.stringify({ msg: 'backfill_start', cutoff }));
  const stats = await backfillSingletonClusters(pool, cutoff);
  console.log(JSON.stringify({ msg: 'backfill_done', cutoff, ...stats }));
  await closePool();
}

main().catch(async (err) => {
  console.error(JSON.stringify({ msg: 'migrate_error', err: String(err) }));
  await closePool();
  process.exit(1);
});
