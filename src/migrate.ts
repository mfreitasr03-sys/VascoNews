// migrate.ts — aplica as migrations de db/migrations/*.sql em ordem.
// Idempotente: cada migration usa IF NOT EXISTS / ON CONFLICT.
//
// SÓ migrations, de forma SÍNCRONA antes do listen (o startCommand do
// Render é `node dist/migrate.js && ...`): falha de migration continua
// derrubando o deploy — o servidor também não funcionaria sem o banco.
//
// Os backfills (classificação + clusters singleton) NÃO rodam mais aqui.
// Antes (PR #6) rodavam neste arquivo, antes do listen, e a
// classificação de 284 artigos levou ~5 min no deploy — a porta só
// abriu ~5,5 min depois do início e o Render registrou "Port scan
// timeout". Desde a PR (E), o servidor escuta a porta PRIMEIRO e os
// backfills rodam DEPOIS do listen, em segundo plano, guardados pelo
// lease da ingestão (ver src/backfill.ts e src/server.ts, startServer).
// `npm run migrate` manual também só aplica migrations, sem backfill.

import 'dotenv/config';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './db.js';
import { loadConfig } from './config.js';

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
  await closePool();
}

main().catch(async (err) => {
  console.error(JSON.stringify({ msg: 'migrate_error', err: String(err) }));
  await closePool();
  process.exit(1);
});
