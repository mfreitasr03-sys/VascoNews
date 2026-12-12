// feed-needs-review.test.ts — teste de integração REAL contra o Postgres
// local + HTTP (mesmo padrão de test/needs-review.test.ts, sem mock).
//
// needs_review fora do feed público (ordem do Marlon): artigo com score
// 30–49 NÃO aparece no GET /feed — nem como representante nem como
// membro de cluster — e um cluster só com needs_review some do feed.
// O detalhe GET /clusters/:id continua mostrando a flag, e a contagem
// continua em GET /ingestion/status. Insere artigos próprios (url_hash
// único) e os remove no afterAll, sem tocar nos artigos reais. Se o
// banco não estiver acessível, o bloco é pulado com aviso.
//
// NOTA: com o corte do feed em 50, um cluster só com needs_review
// (max 49) já sumiria pelo corte — o teste do cluster B é guarda de
// regressão da regra "cluster vazio após o filtro some". O que prova o
// filtro de fato é o membro needs_review (A2) ausente dos artigos e das
// fontes do cluster A, que continua visível pelo membro >= 50 (A1).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { upsertScore } from '../src/intelligence/store.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`feed-needs-review.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

describe.skipIf(!dbAvailable)('GET /feed sem needs_review (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  let clusterA: string;
  let clusterB: string;
  let articleA1: string;
  let articleA2: string;
  let articleB1: string;
  let source1Slug: string;
  let source2Slug: string;
  let sourceIds: string[] = [];

  async function insertArticle(
    sourceId: string,
    url: string,
    title: string,
    publishedAt: Date,
  ): Promise<string> {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO articles
         (source_id, url, url_hash, title, excerpt, title_norm, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        sourceId,
        url,
        createHash('sha256').update(url).digest('hex'),
        title,
        'Trecho de teste.',
        title.toLowerCase(),
        publishedAt.toISOString(),
      ],
    );
    return rows[0].id;
  }

  async function score(articleId: string, value: number): Promise<void> {
    await upsertScore(pool, {
      article_id: articleId,
      relevance_score: value,
      relevance_method: 'rules',
      relevance_signals: [`teste:${value}`],
      primary_category: 'outros',
      secondary_categories: [],
      summary: 'Artigo de teste feed-needs-review.',
      content_hash: createHash('sha256').update(`feed-needs-review-${value}-${articleId}`).digest('hex'),
    });
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    for (const file of ['003_needs_review.sql', '004_ingest_lock.sql']) {
      await queryWithDeadlockRetry(pool,
        readFileSync(path.resolve(process.cwd(), 'db', 'migrations', file), 'utf8'),
      );
    }
    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    // Fontes PRÓPRIAS do teste (não depende do seed: banco virgem
    // migrate-only não tem fontes — a versão anterior exigia
    // ">= 2 fontes no banco").
    const stamp = Date.now();
    const mkSource = async (n: number) => {
      const slug = `teste-feed-nr-${n}-${stamp}`;
      const { rows } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool,
        `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
         VALUES ($1, $2, 'rss', 'https://exemplo-teste.invalid/feed/',
                 'https://exemplo-teste.invalid/', false)
         RETURNING id, slug`,
        [slug, `Fonte de teste feed-nr ${n}`],
      );
      return rows[0];
    };
    const s1 = await mkSource(1);
    const s2 = await mkSource(2);
    sourceIds = [s1.id, s2.id];
    source1Slug = s1.slug;
    source2Slug = s2.slug;
    const now = new Date();
    articleA1 = await insertArticle(
      s1.id,
      `https://exemplo.com/feed-nr-a1-${stamp}`,
      'Vasco vence o clássico e assume a liderança',
      now,
    );
    articleA2 = await insertArticle(
      s2.id,
      `https://exemplo.com/feed-nr-a2-${stamp}`,
      'Breno Sales recebe nova proposta do Arsenal',
      new Date(now.getTime() - 60 * 60 * 1000),
    );
    articleB1 = await insertArticle(
      s1.id,
      `https://exemplo.com/feed-nr-b1-${stamp}`,
      'Kaio César é alvo do Vasco para 2027',
      new Date(now.getTime() - 2 * 60 * 60 * 1000),
    );
    await score(articleA1, 80);
    await score(articleA2, 40);
    await score(articleB1, 40);
    const { rows: cA } = await queryWithDeadlockRetry<{ id: string }>(pool,
      "INSERT INTO clusters (title) VALUES ('cluster de teste A (visivel)') RETURNING id",
    );
    const { rows: cB } = await queryWithDeadlockRetry<{ id: string }>(pool,
      "INSERT INTO clusters (title) VALUES ('cluster de teste B (so needs_review)') RETURNING id",
    );
    clusterA = cA[0].id;
    clusterB = cB[0].id;
    await queryWithDeadlockRetry(pool, 'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1, $2), ($3, $2)', [
      articleA1,
      clusterA,
      articleA2,
    ]);
    await queryWithDeadlockRetry(pool, 'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1, $2)', [
      articleB1,
      clusterB,
    ]);
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = ANY($1::uuid[])', [
      [articleA1, articleA2, articleB1],
    ]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM clusters WHERE id = ANY($1::uuid[])', [[clusterA, clusterB]]);
    if (sourceIds.length > 0) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = ANY($1::uuid[])', [sourceIds]);
    }
    await pool.end();
  });

  // Varre o feed seguindo os cursores (até 5 páginas): outros
  // arquivos inserem artigos em paralelo no mesmo banco, então o
  // cluster pode não estar na primeira página (limit máximo 100).
  // Presença E ausência só valem após varrer as páginas — mesmo
  // padrão já usado em takedowns.test.ts.
  async function getFeed(): Promise<Array<Record<string, any>>> {
    const all: Array<Record<string, any>> = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = cursor ? `/feed?limit=100&cursor=${encodeURIComponent(cursor)}` : '/feed?limit=100';
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, any>;
      all.push(...(body.clusters as Array<Record<string, any>>));
      cursor = body.next_cursor as string | null;
      if (!cursor) break;
    }
    return all;
  }

  it('cluster com membro >= 50 aparece, mas sem o membro needs_review', async () => {
    const clusters = await getFeed();
    const cardA = clusters.find((c) => c.id === clusterA);
    expect(cardA).toBeDefined();
    expect(cardA?.representative?.id).toBe(articleA1);
    const memberIds = (cardA?.articles as Array<Record<string, any>>).map((a) => a.id);
    expect(memberIds).toEqual([articleA1]);
    // A fonte do membro needs_review (source2) não aparece no card.
    const slugs = (cardA?.sources as Array<Record<string, any>>).map((s) => s.slug);
    expect(slugs).toEqual([source1Slug]);
    expect(slugs).not.toContain(source2Slug);
  });

  it('cluster só com needs_review some do feed', async () => {
    const clusters = await getFeed();
    expect(clusters.find((c) => c.id === clusterB)).toBeUndefined();
  });

  it('GET /clusters/:id (detalhe) continua mostrando o membro needs_review com a flag', async () => {
    const res = await app.inject({ method: 'GET', url: `/clusters/${clusterA}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const memberIds = (body.articles as Array<Record<string, any>>).map((a) => a.id);
    expect(memberIds).toContain(articleA1);
    expect(memberIds).toContain(articleA2);
    const a2 = (body.articles as Array<Record<string, any>>).find((a) => a.id === articleA2);
    expect(a2?.needs_review).toBe(true);
    expect(a2?.relevance_score).toBe(40);
  });

  it('GET /ingestion/status continua contando needs_review', async () => {
    const res = await app.inject({ method: 'GET', url: '/ingestion/status' });
    expect(res.statusCode).toBe(200);
    // Ao menos os 2 artigos de teste (A2 e B1); o banco pode ter outros.
    expect(res.json().review.needs_review).toBeGreaterThanOrEqual(2);
  });
});
