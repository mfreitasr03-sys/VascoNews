// migrate.ts — aplica as migrations de db/migrations/*.sql em ordem.
// Idempotente: cada migration usa IF NOT EXISTS / ON CONFLICT.
//
// Depois das migrations, roda o backfill de clusters de 1 (singletons):
// artigos acima do corte de relevância e sem cluster ganham um cluster de
// 1. Idempotente (só toca artigos sem vínculo) e roda em TODO deploy — o
// startCommand do Render é `node dist/migrate.js && ...`, então o backfill
// pega também os artigos ingeridos entre o merge da PR e o deploy, sem
// depender de execução manual. Se o backfill falhar, o deploy falha junto
// (o servidor também não funcionaria sem o banco).

import 'dotenv/config';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './db.js';
import { loadConfig } from './config.js';
import { loadIntelligenceConfig } from './intelligence/config.js';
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
  const cutoff = loadIntelligenceConfig().relevance.feed_cutoff;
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
