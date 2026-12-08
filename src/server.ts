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

export const DISCLAIMER =
  'Projeto independente, sem vinculo oficial com o Club de Regatas Vasco da Gama';

const config = loadConfig();
const pool = getPool(config.databaseUrl);
const cache = new Cache(config.redisUrl);

const app = Fastify({ logger: true });

app.addHook('onSend', async (_request, reply, payload) => {
  void reply.header('X-Vasco-News-Disclaimer', DISCLAIMER);
  return payload;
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

export function encodeCursor(publishedAt: string | null, id: string): string {
  return Buffer.from(`${publishedAt ?? ''}|${id}`).toString('base64url');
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
  return { sources: rows, summary: { total: rows.length, ok, errors } };
});

app.get('/api/categories', async () => {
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
