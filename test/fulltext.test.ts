// fulltext.test.ts — teste de integração REAL contra o Postgres
// local (+ unidade sem banco) para a matéria completa (art. 46, I, a
// — migration 009).
//
// - Extração: Readability sobre HTML REAL de 3 fontes diferentes
//   (fixtures em test/fixtures/article-{espn,jogada10,vasconoticias}
//   .html — excertos fiéis das páginas, só sem <script>/<style>/
//   <noscript>/<svg>/<iframe>), com autor (byline) e corpo >= 200
//   caracteres; HTML vazio/curto não extrai.
// - fetchArticleFullText com fetch stubado: sucesso, robots
//   (fetch nem é chamado), HTTP 403, timeout, URL inválida.
// - Autor do RSS: dc:creator / author -> original_author; sem autor
//   -> NULL (matéria não assinada — a exceção permite).
// - Migration 009 idempotente (aplicada 2×); o CHECK rejeita o valor
//   antigo 'sem_autorizacao_presuncao_publica' e aceita 'excecao_art46'.
// - fetchFullTextForVisible (fetch stubado): matéria visível ganha
//   texto completo + republicado_integral + base excecao_art46; falha
//   (403) fica como trecho + link; retirada ativa nem é buscada
//   (skippedTakedown, fetch não chamado); abaixo do corte nem é
//   tentada; 2ª rodada imediata não retenta nada (janela de 24h).
// - API: full_text só aparece no detalhe quando republicado_integral
//   = true (regra existente, confirmada com a base nova).
//
// Insere artigos próprios (URLs únicas com timestamp) e os remove no
// afterAll, sem tocar nos dados reais. Se o banco não estiver
// acessível, o bloco de integração é pulado com aviso (a unidade
// roda sempre).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { upsertScore } from '../src/intelligence/store.js';
import { contentHash } from '../src/intelligence/relevance.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { normalizeRssItem } from '../src/ingest/rss.js';
import { storeArticle } from '../src/ingest/run.js';
import { urlHash } from '../src/ingest/dedup.js';
import {
  extractArticleText,
  fetchArticleFullText,
  fetchFullTextForVisible,
  FULLTEXT_MIN_CHARS,
} from '../src/ingest/fulltext.js';
import {
  registerTakedown,
  REPUBLICATION_BASES,
} from '../src/ingest/takedowns.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres: <redacted>';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`fulltext.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes de integracao pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

function readMigration(file: string): string {
  return readFileSync(path.resolve(process.cwd(), 'db', 'migrations', file), 'utf8');
}

function readFixture(file: string): string {
  return readFileSync(path.resolve(process.cwd(), 'test', 'fixtures', file), 'utf8');
}

describe('extracao de texto completo (HTML real, sem banco)', () => {
  it('ESPN: extrai o corpo e o byline, sem tags', () => {
    const html = readFixture('article-espn.html');
    const r = extractArticleText(html, 'https://www.espn.com.br/futebol/artigo/_/id/17615826/x');
    expect(r).not.toBeNull();
    expect(r!.text.length).toBeGreaterThanOrEqual(FULLTEXT_MIN_CHARS);
    expect(r!.text).toContain('Kaio César');
    expect(r!.text).toContain('Al Hilal');
    expect(r!.text).not.toContain('<');
    expect(r!.byline).toBe('Bruno Andrade e Rodrigo Jufo');
  });

  it('Jogada10: extrai o corpo e o byline', () => {
    const html = readFixture('article-jogada10.html');
    const r = extractArticleText(html, 'https://jogada10.com.br/x/');
    expect(r).not.toBeNull();
    expect(r!.text.length).toBeGreaterThanOrEqual(FULLTEXT_MIN_CHARS);
    expect(r!.text).toContain('Carrillo');
    expect(r!.byline).toBe('Guilherme.Abrahao');
  });

  it('Vasco Noticias: extrai o corpo e o byline', () => {
    const html = readFixture('article-vasconoticias.html');
    const r = extractArticleText(html, 'https://vasconoticias.com.br/x/');
    expect(r).not.toBeNull();
    expect(r!.text.length).toBeGreaterThanOrEqual(FULLTEXT_MIN_CHARS);
    expect(r!.text).toContain('Pedro Vite');
    expect(r!.byline).toBe('Willams Meneses');
  });

  it('HTML vazio, sem corpo ou curto demais nao extrai', () => {
    expect(extractArticleText('', 'https://exemplo.com/x')).toBeNull();
    expect(
      extractArticleText('<html><head><title>x</title></head><body></body></html>', 'https://exemplo.com/x'),
    ).toBeNull();
    expect(
      extractArticleText(
        '<html><body><article><p>Curto.</p></article></body></html>',
        'https://exemplo.com/x',
      ),
    ).toBeNull();
  });

  it('fetchArticleFullText: sucesso com fetch stubado', async () => {
    const html = readFixture('article-espn.html');
    const fetchFn = (async () => new Response(html, { status: 200 })) as typeof fetch;
    const res = await fetchArticleFullText('https://www.espn.com.br/futebol/artigo/_/id/1/x', {
      fetchFn,
      robotsCheck: async () => ({ allowed: true, reason: 'ok' }),
    });
    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.text).toContain('Kaio César');
      expect(res.byline).toBe('Bruno Andrade e Rodrigo Jufo');
    }
  });

  it('fetchArticleFullText: robots desautorizado nem chama o fetch', async () => {
    let called = 0;
    const fetchFn = (async () => {
      called++;
      return new Response('', { status: 200 });
    }) as typeof fetch;
    const res = await fetchArticleFullText('https://exemplo.com/bloqueado', {
      fetchFn,
      robotsCheck: async () => ({ allowed: false, reason: 'robots_disallow' }),
    });
    expect(res.status).toBe('skipped_robots');
    expect(called).toBe(0);
  });

  it('fetchArticleFullText: HTTP 403, timeout e URL invalida viram failed', async () => {
    const res403 = await fetchArticleFullText('https://exemplo.com/403', {
      fetchFn: (async () => new Response('x', { status: 403 })) as typeof fetch,
      robotsCheck: async () => ({ allowed: true, reason: 'ok' }),
    });
    expect(res403).toEqual({ status: 'failed', reason: 'http_403' });

    const timeoutErr = new Error('The operation timed out.');
    timeoutErr.name = 'TimeoutError';
    const resTimeout = await fetchArticleFullText('https://exemplo.com/lento', {
      fetchFn: (async () => {
        throw timeoutErr;
      }) as typeof fetch,
      robotsCheck: async () => ({ allowed: true, reason: 'ok' }),
    });
    expect(resTimeout).toEqual({ status: 'failed', reason: 'timeout' });

    const resUrl = await fetchArticleFullText('nao-e-url', {
      robotsCheck: async () => ({ allowed: true, reason: 'ok' }),
    });
    expect(resUrl).toEqual({ status: 'failed', reason: 'invalid_url' });
  });

  it('autor do RSS: dc:creator / author -> author; sem autor -> null', () => {
    const base = { link: 'https://exemplo.com/materia', title: 'Vasco vence' };
    expect(normalizeRssItem({ ...base, creator: 'Fulana de Tal' } as never, 280)?.author).toBe(
      'Fulana de Tal',
    );
    expect(normalizeRssItem({ ...base, author: 'Beltrano' } as never, 280)?.author).toBe('Beltrano');
    expect(normalizeRssItem({ ...base, dcCreator: 'Ciclana' } as never, 280)?.author).toBe('Ciclana');
    expect(normalizeRssItem({ ...base } as never, 280)?.author).toBeNull();
    expect(normalizeRssItem({ ...base, creator: 'null' } as never, 280)?.author).toBeNull();
  });

  it('a base antiga nao existe mais na lista de bases validas', () => {
    expect(REPUBLICATION_BASES).toEqual(['autorizacao_documentada', 'licenca', 'excecao_art46']);
    expect(REPUBLICATION_BASES as readonly string[]).not.toContain('sem_autorizacao_presuncao_publica');
  });
});

describe.skipIf(!dbAvailable)('materia completa (Postgres real)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  const stamp = Date.now();
  const urlOk = `https://exemplo.com/fulltext-ok-${stamp}`;
  const urlFail = `https://exemplo.com/fulltext-fail-${stamp}`;
  const urlTaken = `https://exemplo.com/fulltext-taken-${stamp}`;
  const urlLow = `https://exemplo.com/fulltext-low-${stamp}`;
  const titleOk = 'Vasco avança por Kaio César e aguarda acerto';
  const titleFail = 'Amuzu é alvo do Vasco para 2027';
  const titleTaken = 'Vasco vence o clássico no retorno a São Januário';
  const titleLow = 'Vasco empata sem gols fora de casa';
  let idOk: string;
  let idFail: string;
  let sourceId: string;
  let idTaken: string;
  let idLow: string;
  const calledUrls: string[] = [];

  async function score(articleId: string, title: string, value: number): Promise<void> {
    await upsertScore(pool, {
      article_id: articleId,
      relevance_score: value,
      relevance_method: 'rules',
      relevance_signals: [`teste:${value}`],
      primary_category: 'outros',
      secondary_categories: [],
      summary: 'Artigo de teste fulltext.',
      content_hash: contentHash(title, 'Trecho de teste.'),
    });
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    // Migration 009 aplicada 2×: a 2ª é no-op (idempotência).
    const sql009 = readMigration('009_materia_completa_art46.sql');
    await queryWithDeadlockRetry(pool, sql009);
    await queryWithDeadlockRetry(pool, sql009);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    // Fonte PRÓPRIA do teste (não depende do seed: banco virgem
    // migrate-only não tem fontes — a versão anterior exigia
    // ">= 1 fonte no banco").
    const sourceSlug = `teste-fulltext-${stamp}`;
    const { rows: srcs } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ($1, 'Fonte de teste fulltext', 'rss',
               'https://exemplo-teste.invalid/feed/', 'https://exemplo-teste.invalid/', false)
       RETURNING id, slug`,
      [sourceSlug],
    );
    const source = srcs[0];
    sourceId = source.id;
    const intel = loadIntelligenceConfig();
    const { rows: cats } = await queryWithDeadlockRetry<{ id: string; slug: string }>(pool, 'SELECT id, slug FROM categories');
    const ctx = {
      pool,
      categoryIds: new Map(cats.map((r) => [r.slug, r.id])),
      sourceIds: new Map([[source.slug, source.id]]),
      retentionCutoff: new Date(0),
      clustering: intel.clustering,
      persons: intel.relevance.signals.persons,
    };
    const now = new Date();
    const sourceCfg = { slug: source.slug, name: source.slug, type: 'rss', feed_url: '', category: 'outros', active: true } as never;

    // storeArticle com autor do RSS (ok) e sem autor (fail/low/taken).
    const resOk = await storeArticle(ctx as never, sourceCfg, {
      externalId: null,
      url: urlOk,
      urlHash: urlHash(urlOk),
      title: titleOk,
      excerpt: 'Trecho de teste.',
      imageUrl: null,
      publishedAt: now,
      lang: 'pt-BR',
      author: 'Autora do RSS',
      raw: {},
    });
    if (resOk.status !== 'inserted') throw new Error(`artigo ok nao inserido: ${resOk.status}`);
    const resFail = await storeArticle(ctx as never, sourceCfg, {
      externalId: null,
      url: urlFail,
      urlHash: urlHash(urlFail),
      title: titleFail,
      excerpt: 'Trecho de teste.',
      imageUrl: null,
      publishedAt: now,
      lang: 'pt-BR',
      author: null,
      raw: {},
    });
    if (resFail.status !== 'inserted') throw new Error(`artigo fail nao inserido: ${resFail.status}`);
    const resTaken = await storeArticle(ctx as never, sourceCfg, {
      externalId: null,
      url: urlTaken,
      urlHash: urlHash(urlTaken),
      title: titleTaken,
      excerpt: 'Trecho de teste.',
      imageUrl: null,
      publishedAt: now,
      lang: 'pt-BR',
      author: null,
      raw: {},
    });
    if (resTaken.status !== 'inserted') throw new Error(`artigo taken nao inserido: ${resTaken.status}`);
    const resLow = await storeArticle(ctx as never, sourceCfg, {
      externalId: null,
      url: urlLow,
      urlHash: urlHash(urlLow),
      title: titleLow,
      excerpt: 'Trecho de teste.',
      imageUrl: null,
      publishedAt: now,
      lang: 'pt-BR',
      author: null,
      raw: {},
    });
    if (resLow.status !== 'inserted') throw new Error(`artigo low nao inserido: ${resLow.status}`);

    const { rows } = await queryWithDeadlockRetry<{ id: string; url: string }>(pool,
      'SELECT id, url FROM articles WHERE url = ANY($1::text[])',
      [[urlOk, urlFail, urlTaken, urlLow]],
    );
    const byUrl = new Map(rows.map((r) => [r.url, r.id]));
    idOk = byUrl.get(urlOk)!;
    idFail = byUrl.get(urlFail)!;
    idTaken = byUrl.get(urlTaken)!;
    idLow = byUrl.get(urlLow)!;
    await score(idOk, titleOk, 80);
    await score(idFail, titleFail, 85);
    await score(idTaken, titleTaken, 90);
    await score(idLow, titleLow, 30);

    // Retirada ativa no artigo taken ANTES da coleta.
    await registerTakedown(pool, {
      content_kind: 'article',
      content_ref: urlHash(urlTaken),
      requested_by: 'teste-fulltext-takedown',
      reason: 'teste',
    });
  });

  afterAll(async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = ANY($1::uuid[])', [
      [idOk, idFail, idTaken, idLow].filter(Boolean),
    ]);
    await queryWithDeadlockRetry(pool, "DELETE FROM content_takedowns WHERE requested_by LIKE 'teste-fulltext%'");
    if (sourceId) await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = $1', [sourceId]);
    await pool.end();
  });

  it('migration 009 criou as colunas de coleta e trocou o CHECK da base', async () => {
    const cols = await queryWithDeadlockRetry<{ column_name: string }>(pool,
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'articles'
          AND column_name IN ('fulltext_status', 'fulltext_attempted_at')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual([
      'fulltext_attempted_at',
      'fulltext_status',
    ]);
    // Nenhum CHECK da tabela menciona mais o valor antigo.
    const oldChecks = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM pg_constraint
        WHERE conrelid = 'articles'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%sem_autorizacao_presuncao_publica%'`,
    );
    expect(Number(oldChecks.rows[0].n)).toBe(0);
    const newCheck = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM pg_constraint
        WHERE conname = 'articles_republication_basis_chk'`,
    );
    expect(Number(newCheck.rows[0].n)).toBe(1);
  });

  it('CHECK rejeita a base antiga e aceita excecao_art46', async () => {
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO articles (source_id, url, url_hash, title, excerpt, title_norm, published_at,
           republication_basis, republicado_integral)
         VALUES ($3, $1, $2, 'x', 'y', 'x', now(),
           'sem_autorizacao_presuncao_publica', true)`,
        [`https://exemplo.com/fulltext-check-${stamp}`, urlHash(`https://exemplo.com/fulltext-check-${stamp}`), sourceId],
      ),
    ).rejects.toThrow(/check constraint/i);
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO articles (source_id, url, url_hash, title, excerpt, title_norm, published_at,
         republication_basis, republicado_integral, full_text)
       VALUES ($3, $1, $2, 'x', 'y', 'x', now(),
         'excecao_art46', true, 'Texto de teste.') RETURNING id`,
      [`https://exemplo.com/fulltext-check-ok-${stamp}`, urlHash(`https://exemplo.com/fulltext-check-ok-${stamp}`), sourceId],
    );
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE id = $1', [rows[0].id]);
  });

  it('storeArticle gravou o autor do RSS em original_author', async () => {
    const { rows } = await queryWithDeadlockRetry<{ original_author: string | null }>(pool,
      'SELECT original_author FROM articles WHERE id = $1',
      [idOk],
    );
    expect(rows[0].original_author).toBe('Autora do RSS');
    const { rows: rowsFail } = await queryWithDeadlockRetry<{ original_author: string | null }>(pool,
      'SELECT original_author FROM articles WHERE id = $1',
      [idFail],
    );
    expect(rowsFail[0].original_author).toBeNull();
  });

  it('coleta: ok ganha texto completo, 403 fica como trecho, retirada nem e buscada, abaixo do corte nem e tentada', async () => {
    const espnHtml = readFixture('article-espn.html');
    const fetchFn = (async (input: RequestInfo | URL) => {
      const u = String(input);
      calledUrls.push(u);
      if (u === urlOk) return new Response(espnHtml, { status: 200 });
      return new Response('x', { status: 403 });
    }) as typeof fetch;
    const stats = await fetchFullTextForVisible(
      pool,
      { fetchFn, robotsCheck: async () => ({ allowed: true, reason: 'ok' }) },
      { limit: 50, onlyIds: [idOk, idFail, idTaken, idLow] },
    );
    expect(stats.error).toBeUndefined();
    // Só 3 tentados: o abaixo do corte (idLow) nem é candidato.
    expect(stats.attempted).toBe(3);
    expect(stats.ok).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.skippedTakedown).toBe(1);

    const { rows: okRows } = await queryWithDeadlockRetry<{
      full_text: string | null;
      original_author: string | null;
      republication_basis: string | null;
      republicado_integral: boolean;
      fulltext_status: string | null;
    }>(pool,
      `SELECT full_text, original_author, republication_basis, republicado_integral, fulltext_status
         FROM articles WHERE id = $1`,
      [idOk],
    );
    expect(okRows[0].republicado_integral).toBe(true);
    expect(okRows[0].republication_basis).toBe('excecao_art46');
    expect(okRows[0].full_text).toContain('Kaio César');
    // Autor do RSS prevalece sobre o byline da página.
    expect(okRows[0].original_author).toBe('Autora do RSS');
    expect(okRows[0].fulltext_status).toBe('ok');

    const { rows: failRows } = await queryWithDeadlockRetry<{
      full_text: string | null;
      republicado_integral: boolean;
      fulltext_status: string | null;
    }>(pool,
      `SELECT full_text, republicado_integral, fulltext_status FROM articles WHERE id = $1`,
      [idFail],
    );
    expect(failRows[0].full_text).toBeNull();
    expect(failRows[0].republicado_integral).toBe(false);
    expect(failRows[0].fulltext_status).toBe('failed');

    const { rows: takenRows } = await queryWithDeadlockRetry<{
      full_text: string | null;
      republicado_integral: boolean;
      fulltext_status: string | null;
    }>(pool,
      `SELECT full_text, republicado_integral, fulltext_status FROM articles WHERE id = $1`,
      [idTaken],
    );
    expect(takenRows[0].full_text).toBeNull();
    expect(takenRows[0].republicado_integral).toBe(false);
    expect(takenRows[0].fulltext_status).toBe('skipped_takedown');
    expect(calledUrls).not.toContain(urlTaken);

    const { rows: lowRows } = await queryWithDeadlockRetry<{
      full_text: string | null;
      fulltext_status: string | null;
    }>(pool, `SELECT full_text, fulltext_status FROM articles WHERE id = $1`, [idLow]);
    expect(lowRows[0].full_text).toBeNull();
    expect(lowRows[0].fulltext_status).toBeNull();
    expect(calledUrls).not.toContain(urlLow);

    // 2ª rodada imediata não retenta nada (janela de 24h).
    const stats2 = await fetchFullTextForVisible(
      pool,
      { fetchFn, robotsCheck: async () => ({ allowed: true, reason: 'ok' }) },
      { limit: 50, onlyIds: [idOk, idFail, idTaken, idLow] },
    );
    expect(stats2.attempted).toBe(0);
  });

  it('API: full_text so aparece no detalhe quando republicado_integral=true', async () => {
    const resOk = await app.inject({ method: 'GET', url: `/articles/${idOk}` });
    expect(resOk.statusCode).toBe(200);
    const bodyOk = resOk.json() as Record<string, unknown>;
    expect(bodyOk.full_text).toContain('Kaio César');
    expect(bodyOk.original_author).toBe('Autora do RSS');
    expect(bodyOk.republication_basis).toBe('excecao_art46');
    expect(bodyOk.republicado_integral).toBe(true);

    const resFail = await app.inject({ method: 'GET', url: `/articles/${idFail}` });
    expect(resFail.statusCode).toBe(200);
    const bodyFail = resFail.json() as Record<string, unknown>;
    expect(bodyFail).not.toHaveProperty('full_text');
    expect(bodyFail).not.toHaveProperty('original_author');
  });
});
