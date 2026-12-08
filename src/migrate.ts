// migrate.ts — aplica as migrations de db/migrations/*.sql em ordem.
// Idempotente: cada migration usa IF NOT EXISTS / ON CONFLICT.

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
