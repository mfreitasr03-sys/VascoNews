// takedowns.test.ts — teste de integração REAL contra o Postgres
// local + HTTP (mesmo padrão de test/feed-needs-review.test.ts).
//
// Política editorial (migration 007): retirada imediata de conteúdo.
// - Artigo/vídeo com retirada ativa some do feed, dos clusters, da
//   busca, do detalhe e dos vídeos — e o cache das listas é invalidado
//   (a remoção é imediata, não "em até 60s").
// - O registro da retirada NUNCA some (auditoria): nem a retenção o
//   apaga, nem a revogação — revogar só muda o status.
// - A ingestão NÃO reimporta URL/video_id com retirada ativa.
// - full_text só é servido quando republicado_integral = true (com
//   base registrada); o CHECK do banco rejeita a marcação sem base.
// - A migration 007 é idempotente (aplicada 2× sem erro).
//
// Insere artigos/vídeo próprios (url_hash / video_id únicos) e os
// remove no afterAll, sem tocar nos dados reais. Se o banco não
// estiver acessível, o bloco é pulado com aviso.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { upsertScore } from '../src/intelligence/store.js';
import { contentHash } from '../src/intelligence/relevance.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { storeArticle } from '../src/ingest/run.js';
import { storeVideo, type NormalizedVideo } from '../src/ingest/youtube-rss.js';
import { urlHash } from '../src/ingest/dedup.js';
import type { NormalizedArticle } from '../src/ingest/rss.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';
// Token do endpoint de admin SÓ para este teste (nunca é um segredo
// real: o servidor de teste roda local e o token morre com ele).
const TEST_ADMIN_TOKEN = 'token-de-teste-takedown';
process.env.INGEST_TOKEN = TEST_ADMIN_TOKEN;

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`takedowns.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

function readMigration(file: string): string {
  return readFileSync(path.resolve(process.cwd(), 'db', 'migrations', file), 'utf8');
}

const TEST_VIDEO_ID = 'tak3d0wn7e5'; // 11 chars, formato de video_id (sintético, sem vídeo real)

describe.skipIf(!dbAvailable)('retirada imediata (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  let clusterA: string;
  let clusterB: string;
  let articleA1: string;
  let articleA2: string;
  let articleB1: string;
  let videoV1: string;
  let takedownA2Id: string;
  let takedownB1Id: string;
  let takedownV1Id: string;
  let source1Slug: string;
  let sourceIds: string[] = [];

  const stamp = Date.now();
  const urlA1 = `https://exemplo.com/takedown-a1-${stamp}`;
  const urlA2 = `https://exemplo.com/takedown-a2-${stamp}`;
  const urlB1 = `https://exemplo.com/takedown-b1-${stamp}`;
  const urlV1 = `https://www.youtube.com/watch?v=${TEST_VIDEO_ID}`;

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

  // Hash REAL do conteúdo (mesmo que o classificador calcula): um
  // hash inventado faria o classifyUnscored de OUTRO arquivo de teste
  // (que roda em paralelo no mesmo banco) reclassificar o artigo por
  // regras — foi o que derrubou o teste de revoke na suíte completa
  // (85 virou 45, needs_review). Com o hash certo, o classificador
  // vê o score como válido e não toca nele.
  async function score(articleId: string, title: string, value: number): Promise<void> {
    await upsertScore(pool, {
      article_id: articleId,
      relevance_score: value,
      relevance_method: 'rules',
      relevance_signals: [`teste:${value}`],
      primary_category: 'outros',
      secondary_categories: [],
      summary: 'Artigo de teste takedowns.',
      content_hash: contentHash(title, 'Trecho de teste.'),
    });
  }

  function authHeaders() {
    return { authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
  }

  async function getJson(url: string, headers?: Record<string, string>) {
    const res = await app.inject({ method: 'GET', url, headers });
    expect(res.statusCode).toBe(200);
    return res.json() as Record<string, any>;
  }

  // Busca um cluster no feed seguindo os cursores (até 5 páginas):
  // outros arquivos de teste inserem artigos em paralelo no mesmo
  // banco, então o cluster pode não estar na primeira página (limit
  // máximo 100). Presença E ausência só valem após varrer as páginas.
  async function findClusterInFeed(clusterId: string): Promise<Record<string, any> | undefined> {
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = cursor ? `/feed?limit=100&cursor=${encodeURIComponent(cursor)}` : '/feed?limit=100';
      const body = await getJson(url);
      const found = (body.clusters as Array<Record<string, any>>).find((c) => c.id === clusterId);
      if (found) return found;
      cursor = body.next_cursor as string | null;
      if (!cursor) return undefined;
    }
    return undefined;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    // Migration 007 aplicada 2×: a 2ª é no-op (idempotência).
    const sql007 = readMigration('007_politica_editorial.sql');
    await queryWithDeadlockRetry(pool, sql007);
    await queryWithDeadlockRetry(pool, sql007);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    // Fontes PRÓPRIAS do teste (não depende do seed: banco virgem
    // migrate+seed tem fontes, migrate-only não tem nenhuma — a
    // versão anterior exigia ">= 2 fontes no banco" e quebrava no
    // banco recém-migrado).
    const mkSource = async (n: number) => {
      const slug = `teste-takedown-${n}-${stamp}`;
      const { rows } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool,
        `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
         VALUES ($1, $2, 'rss', 'https://exemplo-teste.invalid/feed/',
                 'https://exemplo-teste.invalid/', false)
         RETURNING id, slug`,
        [slug, `Fonte de teste takedown ${n}`],
      );
      return rows[0];
    };
    const s1 = await mkSource(1);
    const s2 = await mkSource(2);
    sourceIds = [s1.id, s2.id];
    source1Slug = s1.slug;
    const now = new Date();
    articleA1 = await insertArticle(s1.id, urlA1, 'Vasco vence o clássico e assume a liderança', now);
    articleA2 = await insertArticle(s2.id, urlA2, 'Breno Sales recebe nova proposta do Arsenal', new Date(now.getTime() - 60 * 60 * 1000));
    articleB1 = await insertArticle(s1.id, urlB1, 'Kaio César é alvo do Vasco para 2027', new Date(now.getTime() - 2 * 60 * 60 * 1000));
    await score(articleA1, 'Vasco vence o clássico e assume a liderança', 80);
    await score(articleA2, 'Breno Sales recebe nova proposta do Arsenal', 85);
    await score(articleB1, 'Kaio César é alvo do Vasco para 2027', 90);
    const { rows: cA } = await queryWithDeadlockRetry<{ id: string }>(pool,
      "INSERT INTO clusters (title) VALUES ('cluster de teste takedown A') RETURNING id",
    );
    const { rows: cB } = await queryWithDeadlockRetry<{ id: string }>(pool,
      "INSERT INTO clusters (title) VALUES ('cluster de teste takedown B') RETURNING id",
    );
    clusterA = cA[0].id;
    clusterB = cB[0].id;
    await queryWithDeadlockRetry(pool, 'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1, $2), ($3, $2)', [
      articleA1, clusterA, articleA2,
    ]);
    await queryWithDeadlockRetry(pool, 'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1, $2)', [
      articleB1, clusterB,
    ]);
    // Vídeo de teste (canal isolado 'test-canal-takedown').
    const video: NormalizedVideo = {
      videoId: TEST_VIDEO_ID,
      channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      channelSlug: 'test-canal-takedown',
      channelName: 'Canal de Teste Takedown',
      title: 'Vasco vence o clássico: os gols',
      description: 'Descrição de teste.',
      thumbnailUrl: `https://i3.ytimg.com/vi/${TEST_VIDEO_ID}/hqdefault.jpg`,
      url: urlV1,
      publishedAt: now,
    };
    const stored = await storeVideo(pool, video);
    if (stored.status !== 'inserted' || !stored.id) {
      throw new Error(`video de teste nao inserido: ${stored.status}`);
    }
    videoV1 = stored.id;
    await queryWithDeadlockRetry(pool,
      `INSERT INTO video_scores
         (video_id, relevance_score, relevance_method, relevance_signals,
          primary_category, secondary_categories, summary, content_hash)
       VALUES ($1, 80, 'rules', '[]'::jsonb, 'outros', '{}', 'Video de teste takedowns.', $2)`,
      [videoV1, contentHash('Vasco vence o clássico: os gols', 'Descrição de teste.')],
    );
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = ANY($1::uuid[])', [
      [articleA1, articleA2, articleB1],
    ]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM videos WHERE id = $1', [videoV1]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM clusters WHERE id = ANY($1::uuid[])', [[clusterA, clusterB]]);
    await queryWithDeadlockRetry(pool, "DELETE FROM content_takedowns WHERE requested_by LIKE 'teste-takedowns%'");
    if (sourceIds.length > 0) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = ANY($1::uuid[])', [sourceIds]);
    }
    await pool.end();
  });

  it('migration 007 criou a tabela e as colunas de republicação', async () => {
    const tables = await queryWithDeadlockRetry<{ n: string }>(pool,
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'content_takedowns'",
    );
    expect(Number(tables.rows[0].n)).toBe(1);
    const cols = await queryWithDeadlockRetry<{ column_name: string }>(pool,
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'articles'
          AND column_name IN ('full_text', 'original_author', 'republication_basis', 'republicado_integral')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual([
      'full_text', 'original_author', 'republicado_integral', 'republication_basis',
    ]);
  });

  it('full_text só é servido quando republicado_integral=true com base; CHECK exige a base', async () => {
    // Marcação sem base é rejeitada pelo CHECK do banco.
    await expect(
      queryWithDeadlockRetry(pool, 'UPDATE articles SET republicado_integral = true WHERE id = $1', [articleA1]),
    ).rejects.toThrow(/articles_republicado_basis_chk/);
    // Texto completo guardado SEM a marcação: não aparece na resposta.
    await queryWithDeadlockRetry(pool,
      "UPDATE articles SET full_text = 'TEXTO COMPLETO NAO MARCADO', original_author = 'Autor Oculto' WHERE id = $1",
      [articleA1],
    );
    const hidden = await getJson(`/articles/${articleA1}`);
    expect(hidden).not.toHaveProperty('full_text');
    expect(hidden).not.toHaveProperty('original_author');
    // Marcado com base: aparece, com autor e base.
    await queryWithDeadlockRetry(pool,
      `UPDATE articles SET full_text = 'Texto completo de teste, republicado com licenca.',
        original_author = 'Autora de Teste', republication_basis = 'licenca',
        republicado_integral = true WHERE id = $1`,
      [articleA2],
    );
    const shown = await getJson(`/articles/${articleA2}`);
    expect(shown.full_text).toContain('Texto completo de teste');
    expect(shown.original_author).toBe('Autora de Teste');
    expect(shown.republication_basis).toBe('licenca');
    expect(shown.republicado_integral).toBe(true);
  });

  it('admin de retiradas exige token (401 sem ele ou com ele errado)', async () => {
    const noToken = await app.inject({ method: 'POST', url: '/admin/takedowns', payload: {} });
    expect(noToken.statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'POST', url: '/admin/takedowns',
      headers: { authorization: 'Bearer token-errado' }, payload: {},
    });
    expect(wrong.statusCode).toBe(401);
    const listNoToken = await app.inject({ method: 'GET', url: '/admin/takedowns' });
    expect(listNoToken.statusCode).toBe(401);
  });

  it('retirada do artigo some do feed, da busca, do detalhe e do cluster — e o cache é invalidado', async () => {
    // Aquece o cache das listas ANTES da retirada: se a invalidação
    // não funcionasse, o artigo continuaria aparecendo por até 60s.
    const before = await getJson('/articles?limit=100');
    expect((before.articles as Array<Record<string, any>>).map((a) => a.id)).toContain(articleA2);
    const beforeVideos = await getJson('/videos?limit=100');
    expect((beforeVideos.videos as Array<Record<string, any>>).map((v) => v.id)).toContain(videoV1);

    const res = await app.inject({
      method: 'POST', url: '/admin/takedowns', headers: authHeaders(),
      payload: {
        content_kind: 'article', url: urlA2, source_slug: 'teste',
        requested_by: 'teste-takedowns-veiculo', reason: 'pedido do veiculo (teste)',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as Record<string, any>;
    expect(body.takedown.status).toBe('active');
    expect(body.takedown.content_ref).toBe(urlHash(urlA2));
    expect(body.created).toBe(true);
    takedownA2Id = body.takedown.id;

    // Lista (mesma URL cacheada antes): o artigo sumiu — cache invalidado.
    const after = await getJson('/articles?limit=100');
    expect((after.articles as Array<Record<string, any>>).map((a) => a.id)).not.toContain(articleA2);
    expect((after.articles as Array<Record<string, any>>).map((a) => a.id)).toContain(articleA1);
    // Detalhe vira 404.
    const detail = await app.inject({ method: 'GET', url: `/articles/${articleA2}` });
    expect(detail.statusCode).toBe(404);
    // Busca por título não o encontra.
    const search = await getJson('/articles?limit=100&q=Breno%20Sales');
    expect((search.articles as Array<Record<string, any>>).map((a) => a.id)).not.toContain(articleA2);
    // Feed: cluster A continua (A1), sem o membro retirado e sem a fonte dele.
    const cardA = await findClusterInFeed(clusterA);
    expect(cardA).toBeDefined();
    expect((cardA?.articles as Array<Record<string, any>>).map((a) => a.id)).toEqual([articleA1]);
    expect((cardA?.sources as Array<Record<string, any>>).map((s) => s.slug)).toEqual([source1Slug]);
    // Detalhe do cluster: membro retirado fora.
    const cluster = await getJson(`/clusters/${clusterA}`);
    expect((cluster.articles as Array<Record<string, any>>).map((a) => a.id)).toEqual([articleA1]);
    // Relacionados de A1: A2 fora. (Só existe a variante /api para
    // related — a rota sem /api não está registrada no servidor.)
    const related = await getJson(`/api/articles/${articleA1}/related`);
    expect((related.articles as Array<Record<string, any>>).map((a) => a.id)).not.toContain(articleA2);
    // Auditoria: o registro existe e o artigo continua no banco (só oculto).
    const status = await getJson('/ingestion/status');
    expect(status.takedowns.active).toBeGreaterThanOrEqual(1);
    const kept = await queryWithDeadlockRetry<{ n: string }>(pool, 'SELECT COUNT(*) AS n FROM articles WHERE id = $1', [articleA2]);
    expect(Number(kept.rows[0].n)).toBe(1);
  });

  it('cluster só com conteúdo retirado some do feed', async () => {
    // Registra pelo endpoint de admin (caminho real de produção), não
    // direto no banco: o endpoint invalida o cache do feed. O registro
    // direto via registerTakedown() não invalida — e o /feed cacheado
    // (P0-B1, TTL 60s) seguiria exibindo o cluster até expirar.
    const res = await app.inject({
      method: 'POST', url: '/admin/takedowns', headers: authHeaders(),
      payload: {
        content_kind: 'article', url: urlB1, source_slug: 'teste',
        requested_by: 'teste-takedowns-veiculo', reason: 'pedido do veiculo (teste)',
      },
    });
    expect(res.statusCode).toBe(201);
    takedownB1Id = (res.json() as Record<string, any>).takedown.id;
    expect(await findClusterInFeed(clusterB)).toBeUndefined();
    const detail = await app.inject({ method: 'GET', url: `/clusters/${clusterB}` });
    expect(detail.statusCode).toBe(404);
  });

  it('retirada do vídeo some da lista e do detalhe (cache invalidado)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/takedowns', headers: authHeaders(),
      payload: {
        content_kind: 'video', url: urlV1,
        requested_by: 'teste-takedowns-canal', reason: 'pedido do canal (teste)',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as Record<string, any>;
    expect(body.takedown.content_ref).toBe(TEST_VIDEO_ID);
    takedownV1Id = body.takedown.id;

    const list = await getJson('/videos?limit=100');
    expect((list.videos as Array<Record<string, any>>).map((v) => v.id)).not.toContain(videoV1);
    const detail = await app.inject({ method: 'GET', url: `/videos/${TEST_VIDEO_ID}` });
    expect(detail.statusCode).toBe(404);
    const detailUuid = await app.inject({ method: 'GET', url: `/videos/${videoV1}` });
    expect(detailUuid.statusCode).toBe(404);
    // O vídeo continua no banco (só oculto) e o registro existe.
    const kept = await queryWithDeadlockRetry<{ n: string }>(pool, 'SELECT COUNT(*) AS n FROM videos WHERE id = $1', [videoV1]);
    expect(Number(kept.rows[0].n)).toBe(1);
    const audit = await getJson('/admin/takedowns?limit=100', authHeaders());
    expect((audit.takedowns as Array<Record<string, any>>).map((t) => t.id)).toContain(takedownV1Id);
  });

  it('ingestão não reimporta conteúdo com retirada ativa', async () => {
    const intel = loadIntelligenceConfig();
    const { rows: cats } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool, 'SELECT id, slug FROM categories');
    const { rows: srcs } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool, 'SELECT id, slug FROM sources');
    const ctx = {
      pool,
      categoryIds: new Map(cats.map((r) => [r.slug, r.id])),
      sourceIds: new Map(srcs.map((r) => [r.slug, r.id])),
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const article: NormalizedArticle = {
      externalId: null,
      url: urlA2,
      urlHash: urlHash(urlA2),
      title: 'Breno Sales recebe nova proposta do Arsenal',
      excerpt: 'Trecho de teste.',
      imageUrl: null,
      publishedAt: new Date(),
      lang: 'pt-BR',
      raw: {},
    };
    // storeArticle é a função interna da ingestão (run.ts) — o cast
    // contorna o DbContext não exportado; o formato é o mesmo de lá.
    const res = await storeArticle(ctx as never, { slug: srcs[0].slug } as never, article);
    expect(res.status).toBe('taken_down');
    const videoRes = await storeVideo(pool, {
      videoId: TEST_VIDEO_ID,
      channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      channelSlug: 'test-canal-takedown',
      channelName: 'Canal de Teste Takedown',
      title: 'Vasco vence o clássico: os gols',
      description: 'Descrição de teste.',
      thumbnailUrl: null,
      url: urlV1,
      publishedAt: new Date(),
    });
    expect(videoRes.status).toBe('taken_down');
  });

  it('revogar devolve o conteúdo ao público e libera a reimportação — sem apagar a auditoria', async () => {
    const res = await app.inject({
      method: 'POST', url: `/admin/takedowns/${takedownA2Id}/revoke`, headers: authHeaders(),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Record<string, any>).takedown.status).toBe('revoked');

    const detail = await app.inject({ method: 'GET', url: `/articles/${articleA2}` });
    expect(detail.statusCode).toBe(200);
    const cardA = await findClusterInFeed(clusterA);
    expect((cardA?.articles as Array<Record<string, any>>).map((a) => a.id)).toContain(articleA2);
    // Reimportação liberada: o artigo já existe, então vira dup_url (não taken_down).
    const intel = loadIntelligenceConfig();
    const { rows: cats } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool, 'SELECT id, slug FROM categories');
    const { rows: srcs } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool, 'SELECT id, slug FROM sources');
    const ctx = {
      pool,
      categoryIds: new Map(cats.map((r) => [r.slug, r.id])),
      sourceIds: new Map(srcs.map((r) => [r.slug, r.id])),
      retentionCutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const again = await storeArticle(ctx as never, { slug: srcs[0].slug } as never, {
      externalId: null, url: urlA2, urlHash: urlHash(urlA2),
      title: 'Breno Sales recebe nova proposta do Arsenal', excerpt: 'Trecho de teste.',
      imageUrl: null, publishedAt: new Date(), lang: 'pt-BR', raw: {},
    });
    expect(again.status).toBe('dup_url');
    // A auditoria continua: o registro revogado existe, com resolved_at.
    const { rows } = await queryWithDeadlockRetry<{ status: string; resolved_at: string | null }>(pool,
      'SELECT status, resolved_at FROM content_takedowns WHERE id = $1', [takedownA2Id],
    );
    expect(rows[0].status).toBe('revoked');
    expect(rows[0].resolved_at).not.toBeNull();
    // As outras retiradas (B1 e V1) seguem ativas.
    const status = await getJson('/ingestion/status');
    expect(status.takedowns.active).toBeGreaterThanOrEqual(2);
  });
});
