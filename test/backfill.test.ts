// backfill.test.ts — PR (E): backfills pós-listen em lote, guardados
// pelo lease da ingestão. Teste de integração REAL contra o Postgres
// local (mesmo padrão de test/classify-backfill.test.ts, sem mock).
//
// O que é pinado aqui:
//   (i) backfill em lote: UMA consulta para os scores existentes
//       (nada de um getExistingScore por artigo) e gravação em lotes —
//       o total de queries da rodada fica em dezenas, não centenas;
//   (ii) lease detido por outro dono: o backfill é pulado (skipped),
//        não classifica nada e não rouba o lease do dono.
// Se o banco não estiver acessível, o bloco é pulado com aviso.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { runBackfills, type BackfillStatus } from '../src/backfill.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`backfill.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

// Mesmo UPDATE de aquisição de src/ingest/lock.ts (lease 600s).
const ACQUIRE_SQL = `UPDATE ingest_lock
   SET run_id = $1, started_at = now(),
       locked_until = now() + ($2 || ' seconds')::interval,
       updated_at = now()
 WHERE id = 1 AND (locked_until IS NULL OR locked_until < now())
 RETURNING id`;

const RELEASE_SQL = `UPDATE ingest_lock
   SET run_id = NULL, started_at = NULL, locked_until = NULL,
       updated_at = now()
 WHERE id = 1 AND run_id = $1`;

describe.skipIf(!dbAvailable)('backfill pós-listen em lote (Postgres real)', () => {
  let pool: pg.Pool;
  let sourceId: string;
  const articleIds: string[] = [];
  // 12 artigos de teste, todos com "Vasco" no título (score alto pelas
  // regras) e URLs únicas sob um domínio de teste.
  const TITLES = [
    'Vasco vence o clássico em São Januário',
    'Vasco anuncia reforço para o meio-campo',
    'Torcida do Vasco esgota ingressos em São Januário',
    'Vasco vence de novo e assume a liderança',
    'Elenco do Vasco treina para o clássico',
    'Vasco acerta patrocínio para a temporada',
    'Base do Vasco revela joia de 17 anos',
    'Vasco empata fora de casa pelo Brasileirão',
    'Comissão do Vasco define time titular',
    'Vasco vence nos pênaltis e avança na Copa',
    'Zagueiro do Vasco é convocado para a seleção',
    'Vasco inaugura centro de treinamento reformado',
  ];

  async function countScores(ids: string[]): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM article_scores WHERE article_id = ANY($1)',
      [ids],
    );
    return Number(rows[0].n);
  }

  async function countClusters(ids: string[]): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM article_clusters WHERE article_id = ANY($1)',
      [ids],
    );
    return Number(rows[0].n);
  }

  async function holderRunId(): Promise<string | null> {
    const { rows } = await queryWithDeadlockRetry<{ run_id: string | null }>(pool,
      'SELECT run_id FROM ingest_lock WHERE id = 1',
    );
    return rows[0]?.run_id ?? null;
  }

  /** Pool que grava cada SQL executado (para contar as queries do lote). */
  function countingPool() {
    const queries: string[] = [];
    const wrapped = {
      query: (async (sql: string, params?: unknown[]) => {
        queries.push(typeof sql === 'string' ? sql : String(sql));
        return queryWithDeadlockRetry(pool, sql as never, params as never);
      }) as pg.Pool['query'],
      on: () => undefined,
    } as unknown as pg.Pool;
    return { wrapped, queries };
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    // Aplica as migrations 001–004 (idempotentes) — o teste precisa de
    // articles, article_scores, ingest_lock e categories.
    const dir = path.resolve(process.cwd(), 'db', 'migrations');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await queryWithDeadlockRetry(pool, readFileSync(path.join(dir, file), 'utf8'));
    }
    const src = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ('backfill-test', 'Backfill Test', 'rss', 'https://exemplo.com/feed', 'https://exemplo.com', false)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`,
    );
    sourceId = src.rows[0].id;
    for (let i = 0; i < TITLES.length; i++) {
      const url = `https://exemplo.com/backfill-e-teste/${i}-${Date.now()}`;
      const urlHash = createHash('sha256').update(url).digest('hex');
      const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
        `INSERT INTO articles (source_id, external_id, url, url_hash, title, excerpt, published_at, title_norm)
         VALUES ($1, $2, $3, $4, $5, $6, now(), $7) RETURNING id`,
        [
          sourceId,
          `backfill-e-${i}`,
          url,
          urlHash,
          TITLES[i],
          'Trecho curto de teste do backfill em lote.',
          TITLES[i].toLowerCase(),
        ],
      );
      articleIds.push(rows[0].id);
    }
    expect(articleIds).toHaveLength(TITLES.length);
    expect(await countScores(articleIds)).toBe(0);
  });

  afterAll(async () => {
    if (articleIds.length > 0) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM article_clusters WHERE article_id = ANY($1)', [articleIds]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM article_scores WHERE article_id = ANY($1)', [articleIds]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM article_categories WHERE article_id = ANY($1)', [articleIds]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM clusters WHERE representative_article_id = ANY($1)', [articleIds]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = ANY($1)', [articleIds]);
    }
    await queryWithDeadlockRetry(pool, "DELETE FROM sources WHERE slug = 'backfill-test'");
    // Limpeza best-effort, só de lease expirado (os testes liberam o
    // próprio lease em finally; nunca roubar o de uma rodada real).
    await queryWithDeadlockRetry(pool,
      'UPDATE ingest_lock SET run_id = NULL, started_at = NULL, locked_until = NULL WHERE id = 1 AND locked_until < now()',
    );
    await pool.end();
  });

  it('lease detido por outro dono: backfill pula (skipped) e não classifica', async () => {
    // UUID puro: a coluna ingest_lock.run_id é UUID (prefixo quebraria
    // o UPDATE com "invalid input syntax for type uuid").
    const otherOwner = randomUUID();
    const acquired = await queryWithDeadlockRetry(pool, ACQUIRE_SQL, [otherOwner, '600']);
    expect(acquired.rowCount).toBe(1);
    try {
      const status = await runBackfills(pool);
      expect(status.status).toBe('skipped');
      expect(status.classify).toBeNull();
      expect(status.clusters).toBeNull();
      expect(status.finished_at).not.toBeNull();
      // Não classificou nada dos 12 artigos de teste.
      expect(await countScores(articleIds)).toBe(0);
      // Não roubou o lease do dono.
      expect(await holderRunId()).toBe(otherOwner);
    } finally {
      await queryWithDeadlockRetry(pool, RELEASE_SQL, [otherOwner]);
    }
    expect(await holderRunId()).toBeNull();
  });

  it('backfill em lote: 1 consulta de scores existentes, sem 1 por artigo', async () => {
    // Tenta até 3x: outro arquivo de teste pode estar com o lease por
    // milissegundos (test/ingest-lock.test.ts) — o skip transitório
    // não é falha deste teste.
    let status: BackfillStatus | null = null;
    let queries: string[] = [];
    for (let attempt = 0; attempt < 3 && status?.status !== 'done'; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000));
      const counted = countingPool();
      status = await runBackfills(counted.wrapped);
      queries = counted.queries;
    }
    expect(status?.status).toBe('done');
    expect(status?.error).toBeNull();
    expect(status?.finished_at).not.toBeNull();
    expect(status?.classify).not.toBeNull();
    expect(status?.clusters).not.toBeNull();

    // Os 12 artigos de teste foram classificados e ganharam cluster.
    expect(await countScores(articleIds)).toBe(TITLES.length);
    expect(await countClusters(articleIds)).toBe(TITLES.length);
    // Lease liberado ao fim (só o dono libera — o próximo backfill não
    // seria 'skipped' por lease preso).
    expect(await holderRunId()).toBeNull();

    // Contagem de queries da rodada (banco com ~300 artigos):
    // - a checagem de scores existentes é UMA consulta (ANY);
    // - NENHUMA consulta de score por artigo (o padrão antigo);
    // - o total fica em dezenas — o padrão antigo faria 300+ só na
    //   checagem e 2 por artigo na gravação.
    const existenceAny = queries.filter(
      (q) => q.includes('FROM article_scores') && q.includes('ANY'),
    ).length;
    const existenceSingle = queries.filter((q) =>
      q.includes('SELECT content_hash FROM article_scores WHERE article_id = $1'),
    ).length;
    expect(existenceAny).toBe(1);
    expect(existenceSingle).toBe(0);
    expect(queries.length).toBeLessThan(30);
  });

  it('2ª execução seguida: done, sem reclassificar os artigos de teste', async () => {
    const before = await countScores(articleIds);
    expect(before).toBe(TITLES.length);
    const status = await runBackfills(pool);
    expect(status.status).toBe('done');
    expect(status.classify?.classified).toBe(0);
    expect(await countScores(articleIds)).toBe(TITLES.length);
  });
});
