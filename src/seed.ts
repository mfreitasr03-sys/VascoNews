// seed.ts — sincroniza config/sources.yaml com o banco (upsert por slug)
// e garante as 7 categorias padrão (sem `geral` — removida na PR
// categorias-e-imagens, migration 005). Rode após o migrate: `npm run seed`.

import 'dotenv/config';
import { loadConfig } from './config.js';
import { getPool, closePool } from './db.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);

  const categories: Array<[string, string]> = [
    ['jogo', 'Jogo'],
    ['mercado-da-bola', 'Mercado'],
    ['base', 'Base'],
    ['saf', 'SAF'],
    ['bastidores', 'Bastidores'],
    ['torcida', 'Torcida'],
    ['outros', 'Outros'],
  ];
  for (const [slug, name] of categories) {
    await pool.query(
      'INSERT INTO categories (slug, name) VALUES ($1,$2) ON CONFLICT (slug) DO NOTHING',
      [slug, name],
    );
  }

  for (const s of config.sources) {
    await pool.query(
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active, fetch_interval_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (slug) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         feed_url = EXCLUDED.feed_url,
         site_url = EXCLUDED.site_url,
         active = EXCLUDED.active,
         fetch_interval_minutes = EXCLUDED.fetch_interval_minutes`,
      [s.slug, s.name, s.type, s.feed_url, s.site_url, s.active, s.fetch_interval_minutes ?? 10],
    );
  }
  const { rows } = await pool.query('SELECT slug, active FROM sources ORDER BY slug');
  console.log(JSON.stringify({ msg: 'seed_ok', sources: rows }));
  await closePool();
}

main().catch(async (err) => {
  console.error(JSON.stringify({ msg: 'seed_error', err: String(err) }));
  await closePool();
  process.exit(1);
});
