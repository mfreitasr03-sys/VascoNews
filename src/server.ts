// server.ts — API HTTP (Fastify) da Etapa 1.
//
// Expõe SOMENTE título, trecho curto (<=280 chars), miniatura, fonte, data e
// link original. Nunca o corpo completo da matéria nem o `raw` do feed.
// Todas as respostas carregam o header de disclaimer (projeto independente,
// sem vínculo oficial com o Club de Regatas Vasco da Gama).

import 'dotenv/config';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { loadConfig } from './config.js';
import { getPool, closePool } from './db.js';
import { Cache } from './cache.js';
import { loadIntelligenceConfig } from './intelligence/config.js';
import { runIngest, type IngestStats } from './ingest/run.js';
import { classifyUnscored } from './intelligence/run.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

export const DISCLAIMER =
  'Projeto independente, sem vinculo oficial com o Club de Regatas Vasco da Gama';

const config = loadConfig();
const pool = getPool(config.databaseUrl);
const cache = new Cache(config.redisUrl);
const intelConfig = loadIntelligenceConfig();

const app = Fastify({ logger: true });

app.addHook('onSend', async (_request, reply, payload) => {
  void reply.header('X-Vasco-News-Disclaimer', DISCLAIMER);
  return payload;
});

// Etapa 3 — CORS: a API é pública e só de leitura (GET), EXCETO o POST
// /ingest (Etapa 3.5), que exige token. O PWA roda em origem própria
// (dev :5173, preview :4173, produção em outro host); sem estes headers o
// navegador bloqueia o fetch do app. O curl NÃO bloqueia CORS — por isso o
// problema só apareceu no Lighthouse, com navegador de verdade. Não há
// auth nos GETs, então `*` é adequado; o POST /ingest é autenticado por
// token (o `*` não o expõe: o token vai no header e é validado no handler).
app.addHook('onRequest', async (request, reply) => {
  reply.header('Access-Control-Allow-Origin', '*');
  reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  reply.header('Access-Control-Allow-Headers', 'Accept, Content-Type, Authorization, X-Ingest-Token');
  if (request.method === 'OPTIONS') {
    reply.code(204).send();
  }
});

interface ArticleRow {
  id: string;
  title: string;
  excerpt: string;
  image_url: string | null;
  published_at: string | null;
  url: string;
  source_slug: string;
  source_name: string;
  category_slug: string | null;
  category_name: string | null;
}

export function toPublicArticle(row: ArticleRow) {
  return {
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    image_url: row.image_url,
    published_at: row.published_at,
    url: row.url,
    source: { slug: row.source_slug, name: row.source_name },
    category: row.category_slug
      ? { slug: row.category_slug, name: row.category_name }
      : null,
    disclaimer: DISCLAIMER,
  };
}

const ARTICLE_SELECT = `
  SELECT a.id, a.title, a.excerpt, a.image_url, a.published_at, a.url,
         s.slug AS source_slug, s.name AS source_name,
         c.slug AS category_slug, c.name AS category_name
    FROM articles a
    JOIN sources s ON s.id = a.source_id
    LEFT JOIN LATERAL (
      SELECT cat.slug, cat.name
        FROM article_categories ac
        JOIN categories cat ON cat.id = ac.category_id
       WHERE ac.article_id = a.id
       ORDER BY cat.slug
       LIMIT 1
    ) c ON true`;

// ATENÇÃO: não acrescente colunas a ARTICLE_SELECT com `, ...` depois dele —
// o texto termina em `) c ON true` (cláusula FROM), e a vírgula cairia no
// FROM, não no SELECT (foi o bug do /feed: "missing FROM-clause entry for
// table sc"). Para membros de cluster, use esta variante completa.
const ARTICLE_SELECT_WITH_SCORE = `
  SELECT a.id, a.title, a.excerpt, a.image_url, a.published_at, a.url,
         s.slug AS source_slug, s.name AS source_name,
         c.slug AS category_slug, c.name AS category_name,
         COALESCE(sc.relevance_score, 0) AS relevance_score,
         COALESCE(sc.needs_review, false) AS needs_review
    FROM articles a
    JOIN sources s ON s.id = a.source_id
    LEFT JOIN LATERAL (
      SELECT cat.slug, cat.name
        FROM article_categories ac
        JOIN categories cat ON cat.id = ac.category_id
       WHERE ac.article_id = a.id
       ORDER BY cat.slug
       LIMIT 1
    ) c ON true
    LEFT JOIN article_scores sc ON sc.article_id = a.id`;

export function encodeCursor(publishedAt: string | Date | null, id: string): string {
  return Buffer.from(`${toCursorTimestamp(publishedAt)}|${id}`).toString('base64url');
}

/**
 * O driver pg devolve timestamptz como Date (não string). Interpolar um Date
 * no cursor geraria "Mon Dec 07 2026 19:15:36 GMT+0000 (...)", que o Postgres
 * rejeita ao decodificar (erro 22007, página 2 com 500). Normaliza para ISO.
 */
export function toCursorTimestamp(value: string | Date | null): string {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : value;
}

export function decodeCursor(cursor: string): { publishedAt: string | null; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const [publishedAt, id] = decoded.split('|');
    if (!id) return null;
    return { publishedAt: publishedAt || null, id };
  } catch {
    return null;
  }
}

app.get('/health', async () => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ok', db: 'ok', cache: cache.backend() };
  } catch {
    return { status: 'degraded', db: 'unreachable', cache: cache.backend() };
  }
});

// ---------------------------------------------------------------------------
// Etapa 3.5 — POST /ingest (alias /api/ingest): dispara uma rodada de
// ingestão (a mesma de `npm run ingest:once` / src/ingest/run.ts).
//
// Autenticação por token secreto (env INGEST_TOKEN), aceito em:
//   - Authorization: Bearer <token>
//   - X-Ingest-Token: <token>
// Sem INGEST_TOKEN configurado no ambiente, o endpoint recusa TUDO com
// 503 — nunca aceita ingestão sem token, nem em dev (segurança acima de
// conveniência; para uso local, gere um token descartável na hora).
// Sem token ou com token errado: 401 JSON, sem rodar a ingestão.
//
// PR (A) — resposta ASSÍNCRONA: com token válido, a rodada é aceita e a
// resposta é 202 IMEDIATA (com run_id + started_at), sem esperar a coleta
// (~121s na ingestão real). A rodada roda em segundo plano e, ao final,
// classifica os artigos novos (regras por padrão; LLM só com
// ANTHROPIC_API_KEY e dentro do teto diário). O resumo da rodada —
// ingestão + classificação — fica consultável em GET /ingestion/status
// (last_run). É o que o agendador externo chama a cada 10 min em produção
// (não há worker gratuito no Render — ver docs/DEPLOY.md).
//
// Trava contra execução dupla: advisory lock do Postgres
// (pg_try_advisory_lock, chave fixa abaixo), numa conexão dedicada que
// fica retida durante toda a rodada. Session-level: se o processo morrer,
// a sessão morre e a trava solta sozinha; e vale entre réplicas ou
// instâncias que compartilham o mesmo banco — uma flag em memória só
// valeria dentro deste processo. Se já houver rodada em curso (neste
// processo ou noutro), a nova chamada responde 409 sem iniciar outra.
// ---------------------------------------------------------------------------

// Chave fixa do advisory lock da ingestão (bigint; qualquer valor serve,
// desde que único neste banco — nenhum outro lock usa este número).
const INGEST_ADVISORY_LOCK_KEY = 20261208;

interface IngestRunRecord {
  run_id: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'done' | 'error';
  ingest?: ReturnType<typeof summarizeIngest>;
  classification?: Awaited<ReturnType<typeof classifyUnscored>> | { error: string };
  error?: string;
}

// Rodada em curso NESTE processo (atalho rápido; a trava de verdade é o
// advisory lock no banco). lastRun guarda o resumo da última rodada
// terminada, para GET /ingestion/status.
let currentRun: { runId: string; startedAt: string } | null = null;
let lastRun: IngestRunRecord | null = null;

/** Tenta o advisory lock; devolve a conexão dedicada (retida na rodada) ou null. */
async function tryAcquireIngestLock(): Promise<pg.PoolClient | null> {
  const client = await pool.connect();
  const { rows } = await client.query<{ acquired: boolean }>(
    'SELECT pg_try_advisory_lock($1) AS acquired',
    [INGEST_ADVISORY_LOCK_KEY],
  );
  if (rows[0]?.acquired) return client;
  client.release();
  return null;
}

async function runIngestInBackground(
  runId: string,
  startedAt: string,
  lockClient: pg.PoolClient,
): Promise<void> {
  try {
    const results = await runIngest({ dryRun: false });
    const ingest = summarizeIngest(results);
    // Classificação dos novos ao fim da rodada (só os sem score — o
    // classificador é idempotente). Best-effort: se falhar, a ingestão
    // já aconteceu e o backfill do deploy cobre os não classificados.
    let classification: IngestRunRecord['classification'];
    try {
      classification = await classifyUnscored(pool);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      app.log.error({ err, msg: 'ingest_classify_error', run_id: runId });
      classification = { error: msg };
    }
    lastRun = {
      run_id: runId,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      status: 'done',
      ingest,
      classification,
    };
    app.log.info({
      msg: 'ingest_run_done',
      run_id: runId,
      ...ingest.summary,
      classified: (classification as { classified?: number })?.classified ?? null,
      ambiguous: (classification as { ambiguous?: number })?.ambiguous ?? null,
      needs_review: (classification as { needsReview?: number })?.needsReview ?? null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    app.log.error({ err, msg: 'ingest_run_error', run_id: runId });
    lastRun = {
      run_id: runId,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      status: 'error',
      error: msg,
    };
  } finally {
    if (currentRun?.runId === runId) currentRun = null;
    // Soltar a conexão dedicada libera o advisory lock.
    lockClient.release();
  }
}

async function handleIngest(request: FastifyRequest, reply: FastifyReply) {
  const configured = process.env.INGEST_TOKEN;
  if (!configured) {
    return reply.code(503).send({ error: 'ingestao nao configurada (INGEST_TOKEN ausente)' });
  }
  const provided = extractIngestToken(request);
  if (!provided || !tokensEqual(provided, configured)) {
    return reply.code(401).send({ error: 'token de ingestao invalido' });
  }
  if (currentRun) {
    return reply.code(409).send({
      error: 'ingestao em andamento',
      run_id: currentRun.runId,
      started_at: currentRun.startedAt,
    });
  }
  // Reserva SÍNCRONA antes de qualquer await: sem ela, duas chamadas
  // simultâneas passariam juntas pela checagem acima enquanto a primeira
  // aguardava o advisory lock. A trava de verdade continua sendo o
  // advisory lock (vale entre processos); esta reserva só ordena as
  // chamadas dentro deste processo.
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  currentRun = { runId, startedAt };
  let lockClient: pg.PoolClient | null;
  try {
    lockClient = await tryAcquireIngestLock();
  } catch (err) {
    currentRun = null;
    request.log.error({ err, msg: 'ingest_lock_error' });
    return reply.code(500).send({ error: 'falha ao travar ingestao' });
  }
  if (!lockClient) {
    // Outra instância/processo pegou a trava entre a checagem em memória
    // e o advisory lock: há rodada em curso, sem iniciar outra.
    currentRun = null;
    return reply.code(409).send({ error: 'ingestao em andamento' });
  }
  void runIngestInBackground(runId, startedAt, lockClient);
  return reply.code(202).send({
    ok: true,
    status: 'accepted',
    run_id: runId,
    started_at: startedAt,
    message: 'rodada de ingestao aceita; acompanhe em GET /ingestion/status',
  });
}

function extractIngestToken(request: FastifyRequest): string | null {
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  const header = request.headers['x-ingest-token'];
  return typeof header === 'string' ? header.trim() : null;
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function summarizeIngest(results: IngestStats[]) {
  const summary = results.reduce(
    (acc, r) => ({
      fetched: acc.fetched + r.fetched,
      inserted: acc.inserted + r.inserted,
      duplicates: acc.duplicates + r.duplicatesUrl + r.duplicatesTitle,
      duplicatesUrl: acc.duplicatesUrl + r.duplicatesUrl,
      duplicatesTitle: acc.duplicatesTitle + r.duplicatesTitle,
      clustered: acc.clustered + r.clustered,
      errors: acc.errors + (r.error ? 1 : 0),
      skipped: acc.skipped + (r.skipped ? 1 : 0),
    }),
    { fetched: 0, inserted: 0, duplicates: 0, duplicatesUrl: 0, duplicatesTitle: 0, clustered: 0, errors: 0, skipped: 0 },
  );
  return { summary, sources: results };
}

app.post('/ingest', handleIngest);
app.post('/api/ingest', handleIngest);

app.get('/api/sources', async () => {
  const { rows } = await pool.query(
    'SELECT slug, name, type, site_url, active FROM sources ORDER BY name',
  );
  return { sources: rows };
});

app.get('/sources', async () => {
  const { rows } = await pool.query(
    'SELECT slug, name, type, site_url, active FROM sources ORDER BY name',
  );
  return { sources: rows };
});

// Status da ingestão: última coleta por fonte, com sucesso/falha e last_error.
// É o painel de monitoramento de fontes quebradas da Etapa 1.
// PR (A): inclui também a rodada em curso (current_run), o resumo da
// última rodada terminada (last_run: ingestão + classificação) e a
// contagem de artigos marcados para revisão (review.needs_review, score
// 30–49). A contagem é best-effort: se a migration 003 ainda não rodou
// (coluna needs_review ausente), vem null em vez de quebrar o endpoint.
app.get('/ingestion/status', async () => {
  const { rows } = await pool.query(
    `SELECT slug, name, type, active, fetch_interval_minutes,
            last_fetched_at, last_error,
            CASE WHEN last_error IS NULL AND last_fetched_at IS NOT NULL THEN 'ok'
                 WHEN last_fetched_at IS NULL THEN 'never_fetched'
                 ELSE 'error' END AS status
       FROM sources ORDER BY name`,
  );
  const ok = rows.filter((r) => r.status === 'ok').length;
  const errors = rows.filter((r) => r.status === 'error').length;
  let needsReview: number | null = null;
  try {
    const review = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM article_scores WHERE needs_review',
    );
    needsReview = Number(review.rows[0]?.count ?? 0);
  } catch {
    needsReview = null;
  }
  return {
    sources: rows,
    summary: { total: rows.length, ok, errors },
    review: { needs_review: needsReview },
    current_run: currentRun
      ? { run_id: currentRun.runId, started_at: currentRun.startedAt, status: 'running' }
      : null,
    last_run: lastRun,
  };
});

app.get('/api/categories', async () => {
  const { rows } = await pool.query('SELECT slug, name FROM categories ORDER BY name');
  return { categories: rows };
});

// Etapa 3: alias sem /api — as demais rotas têm os dois formatos e o
// README documenta GET /categories; o app usa /categories.
app.get('/categories', async () => {
  const { rows } = await pool.query('SELECT slug, name FROM categories ORDER BY name');
  return { categories: rows };
});

async function listArticles(request: FastifyRequest, reply: FastifyReply) {
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const category = query.category;
  const source = query.source;
  const q = (query.q ?? '').trim();
  const from = query.from;
  const to = query.to;
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor && !cursor) {
    return reply.code(400).send({ error: 'cursor invalido' });
  }
  if ((from && Number.isNaN(Date.parse(from))) || (to && Number.isNaN(Date.parse(to)))) {
    return reply.code(400).send({ error: 'from/to devem ser datas ISO validas' });
  }

  const cacheKey = `articles:${category ?? ''}:${source ?? ''}:${q}:${from ?? ''}:${to ?? ''}:${limit}:${query.cursor ?? ''}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }

  const where: string[] = [];
  const params: unknown[] = [];
  if (category) {
    params.push(category);
    where.push(`EXISTS (SELECT 1 FROM article_categories ac
                  JOIN categories c ON c.id = ac.category_id
                 WHERE ac.article_id = a.id AND c.slug = $${params.length})`);
  }
  if (source) {
    params.push(source);
    where.push(`s.slug = $${params.length}`);
  }
  if (q) {
    params.push(q);
    where.push(`a.search_vector @@ plainto_tsquery('portuguese', $${params.length})`);
  }
  if (from) {
    params.push(from);
    where.push(`a.published_at >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    where.push(`a.published_at <= $${params.length}`);
  }
  if (cursor) {
    params.push(cursor.publishedAt, cursor.id);
    where.push(
      `(a.published_at, a.id) < ($${params.length - 1}, $${params.length})`,
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = 'ORDER BY a.published_at DESC NULLS LAST, a.id DESC';
  params.push(limit + 1);
  const { rows } = await pool.query<ArticleRow>(
    `${ARTICLE_SELECT} ${whereSql} ${orderSql} LIMIT $${params.length}`,
    params,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const body = {
    articles: page.map(toPublicArticle),
    next_cursor: hasMore && last ? encodeCursor(last.published_at, last.id) : null,
  };
  await cache.set(cacheKey, JSON.stringify(body), 60);
  reply.header('X-Cache', 'MISS');
  return body;
}

app.get('/api/articles', listArticles);
app.get('/articles', listArticles);

app.get('/api/articles/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const { rows } = await pool.query<ArticleRow>(
    `${ARTICLE_SELECT} WHERE a.id = $1`,
    [id],
  );
  if (!rows[0]) return reply.code(404).send({ error: 'artigo nao encontrado' });
  return toPublicArticle(rows[0]);
});

app.get('/articles/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const { rows } = await pool.query<ArticleRow>(
    `${ARTICLE_SELECT} WHERE a.id = $1`,
    [id],
  );
  if (!rows[0]) return reply.code(404).send({ error: 'artigo nao encontrado' });
  return toPublicArticle(rows[0]);
});

app.get('/api/articles/:id/related', async (request, reply) => {
  const { id } = request.params as { id: string };
  const { rows } = await pool.query<ArticleRow>(
    `${ARTICLE_SELECT}
      JOIN article_clusters ac ON ac.article_id = a.id
     WHERE ac.cluster_id IN (SELECT cluster_id FROM article_clusters WHERE article_id = $1)
       AND a.id <> $1
     ORDER BY a.published_at DESC NULLS LAST, a.id DESC
     LIMIT 20`,
    [id],
  );
  if (rows.length === 0) {
    const exists = await pool.query('SELECT 1 FROM articles WHERE id = $1', [id]);
    if (exists.rowCount === 0) {
      return reply.code(404).send({ error: 'artigo nao encontrado' });
    }
  }
  return { articles: rows.map(toPublicArticle) };
});

// ---------------------------------------------------------------------------
// Etapa 2 — feed por cluster.
//
// GET /feed: um card por cluster (mesmo fato), com a fonte principal e as
// demais listadas. Ordenado por data mais recente do cluster e relevância.
// Só entram clusters cuja maior relevância >= corte configurável
// (config/relevance.json: feed_cutoff). Artigos abaixo do corte ficam
// ocultos no feed, mas NÃO são apagados — continuam em /articles.
// Filtro: ?category=<slug> (categoria principal do representante).
// ---------------------------------------------------------------------------

interface ClusterCardRow {
  id: string;
  title: string;
  summary: string | null;
  // O driver pg devolve timestamptz como Date; o cursor normaliza para ISO.
  latest_published_at: string | Date | null;
  max_relevance: number;
  rep_article_id: string;
  rep_category: string | null;
}

interface ClusterMemberRow extends ArticleRow {
  relevance_score: number | null;
  needs_review: boolean | null;
}

export function encodeFeedCursor(
  latestPublishedAt: string | Date | null,
  maxRelevance: number,
  id: string,
): string {
  return Buffer.from(
    `${toCursorTimestamp(latestPublishedAt)}|${maxRelevance}|${id}`,
  ).toString('base64url');
}

export function decodeFeedCursor(
  cursor: string,
): { latestPublishedAt: string | null; maxRelevance: number; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const [latest, maxRel, id] = decoded.split('|');
    if (!id || Number.isNaN(Number(maxRel))) return null;
    return { latestPublishedAt: latest || null, maxRelevance: Number(maxRel), id };
  } catch {
    return null;
  }
}

const CLUSTER_LIST_SQL = `
  SELECT c.id, c.title, c.summary,
         agg.latest_published_at, agg.max_relevance,
         rep.article_id AS rep_article_id, rep.primary_category AS rep_category
    FROM clusters c
    JOIN (
      SELECT ac.cluster_id,
             MAX(a.published_at) AS latest_published_at,
             MAX(COALESCE(sc.relevance_score, 0)) AS max_relevance
        FROM article_clusters ac
        JOIN articles a ON a.id = ac.article_id
        LEFT JOIN article_scores sc ON sc.article_id = a.id
       GROUP BY ac.cluster_id
    ) agg ON agg.cluster_id = c.id
    JOIN LATERAL (
      SELECT a.id AS article_id, sc.primary_category
        FROM article_clusters ac2
        JOIN articles a ON a.id = ac2.article_id
        LEFT JOIN article_scores sc ON sc.article_id = a.id
       WHERE ac2.cluster_id = c.id
       ORDER BY COALESCE(sc.relevance_score, 0) DESC,
                a.published_at ASC NULLS LAST, a.id ASC
       LIMIT 1
    ) rep ON true`;

async function listFeed(request: FastifyRequest, reply: FastifyReply) {
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const category = query.category;
  const cursor = query.cursor ? decodeFeedCursor(query.cursor) : null;
  if (query.cursor && !cursor) {
    return reply.code(400).send({ error: 'cursor invalido' });
  }
  const cutoff = intelConfig.relevance.feed_cutoff;

  const where: string[] = ['agg.max_relevance >= $1'];
  const params: unknown[] = [cutoff];
  if (category) {
    params.push(category);
    where.push(`rep.primary_category = $${params.length}`);
  }
  if (cursor) {
    params.push(cursor.latestPublishedAt, cursor.maxRelevance, cursor.id);
    where.push(
      `(agg.latest_published_at, agg.max_relevance, c.id) < ($${params.length - 2}, $${params.length - 1}, $${params.length})`,
    );
  }
  params.push(limit + 1);
  const { rows } = await pool.query<ClusterCardRow>(
    `${CLUSTER_LIST_SQL} WHERE ${where.join(' AND ')}
     ORDER BY agg.latest_published_at DESC NULLS LAST, agg.max_relevance DESC, c.id DESC
     LIMIT $${params.length}`,
    params,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const clusters = [];
  for (const row of page) {
    const { rows: members } = await pool.query<ClusterMemberRow>(
      `${ARTICLE_SELECT_WITH_SCORE}
        JOIN article_clusters acl ON acl.article_id = a.id
       WHERE acl.cluster_id = $1
       ORDER BY COALESCE(sc.relevance_score, 0) DESC, a.published_at DESC NULLS LAST`,
      [row.id],
    );
    const rep = members.find((m) => m.id === row.rep_article_id) ?? members[0];
    const sources = [...new Map(members.map((m) => [m.source_slug, { slug: m.source_slug, name: m.source_name }])).values()];
    clusters.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      relevance: row.max_relevance,
      primary_category: row.rep_category,
      published_at: row.latest_published_at,
      representative: rep ? { ...toPublicArticle(rep), relevance_score: rep.relevance_score } : null,
      sources,
      articles: members.map((m) => ({
        id: m.id,
        title: m.title,
        url: m.url,
        published_at: m.published_at,
        relevance_score: m.relevance_score,
        needs_review: m.needs_review ?? false,
        source: { slug: m.source_slug, name: m.source_name },
      })),
    });
  }
  const last = page[page.length - 1];
  return {
    clusters,
    next_cursor:
      hasMore && last
        ? encodeFeedCursor(last.latest_published_at, last.max_relevance, last.id)
        : null,
  };
}

app.get('/feed', listFeed);
app.get('/api/feed', listFeed);

async function getCluster(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const { rows } = await pool.query<ClusterCardRow>(
    `${CLUSTER_LIST_SQL} WHERE c.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return reply.code(404).send({ error: 'cluster nao encontrado' });
  const { rows: members } = await pool.query<ClusterMemberRow>(
    `${ARTICLE_SELECT_WITH_SCORE}
      JOIN article_clusters acl ON acl.article_id = a.id
     WHERE acl.cluster_id = $1
     ORDER BY COALESCE(sc.relevance_score, 0) DESC, a.published_at DESC NULLS LAST`,
    [id],
  );
  const rep = members.find((m) => m.id === row.rep_article_id) ?? members[0];
  const sources = [...new Map(members.map((m) => [m.source_slug, { slug: m.source_slug, name: m.source_name }])).values()];
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    relevance: row.max_relevance,
    primary_category: row.rep_category,
    published_at: row.latest_published_at,
    representative: rep ? { ...toPublicArticle(rep), relevance_score: rep.relevance_score } : null,
    sources,
    articles: members.map((m) => ({
      id: m.id,
      title: m.title,
      excerpt: m.excerpt,
      image_url: m.image_url,
      url: m.url,
      published_at: m.published_at,
      relevance_score: m.relevance_score,
      needs_review: m.needs_review ?? false,
      source: { slug: m.source_slug, name: m.source_name },
      category: m.category_slug ? { slug: m.category_slug, name: m.category_name } : null,
    })),
  };
}

app.get('/clusters/:id', getCluster);
app.get('/api/clusters/:id', getCluster);

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  app
    .listen({ port: config.port, host: '0.0.0.0' })
    .then(() => {
      app.log.info({ port: config.port, msg: 'server_listening' });
    })
    .catch((err) => {
      app.log.error(err);
      void closePool();
      process.exit(1);
    });
}

export default app;
