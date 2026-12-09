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
// Trava contra execução dupla: LEASE na tabela ingest_lock (migration
// 004, uma única linha id = 1, com run_id + locked_until). A aquisição é
// UM statement atômico — UPDATE ... WHERE locked_until IS NULL OR
// locked_until < now() — sem transação aberta e sem conexão retida:
// o lease é dado confirmado no banco, visível a todas as instâncias.
// No fim da rodada, liberação explícita (UPDATE ... WHERE run_id = o
// meu, para nunca soltar o lease de outro dono); se o processo morrer
// sem liberar, o lease expira sozinho em INGEST_LOCK_LEASE_SECONDS
// (padrão 600s) e a próxima rodada assume. Se já houver rodada em curso
// (neste processo ou noutro), a nova chamada responde 409 com o run_id
// da rodada em curso — inclusive de outra instância, porque o lease é
// dado confirmado, não estado de transação.
//
// POR QUE LEASE, E NÃO TRANSAÇÃO ABERTA (row lock FOR UPDATE)?
// A alternativa era BEGIN + SELECT ... FOR UPDATE NOWAIT com a transação
// aberta durante toda a rodada (~2 min). Ela foi descartada:
//   - Uma transação ociosa por ~2 min prende uma das poucas conexões de
//     servidor do pooler (Supavisor: pool pequeno, 15–60 slots conforme
//     o plano) e é o estado "idle in transaction", o perigoso: bloqueia
//     VACUUM nas tabelas tocadas e nunca volta sozinho.
//   - Se idle_in_transaction_session_timeout for definido (o Supabase não
//     publica um padrão para ele), a transação é abortada no meio da
//     rodada e o row lock é liberado SILENCIOSAMENTE enquanto a rodada
//     continua — o mesmo modo de falha silenciosa que motivou trocar o
//     advisory lock, reintroduzido por outro timeout. O lease não tem
//     perda silenciosa: o estado é dado explícito, com validade visível.
//   - statement_timeout (role postgres: teto de 2 min no Supabase) não
//     ameaça os statements curtos do lease nem os da trava por
//     transação — é neutro entre os dois desenhos; o que decide é o
//     risco da transação ociosa longa, não ele.
// O advisory lock de sessão anterior (pg_try_advisory_lock) NÃO é seguro
// no pooler em modo transação (porta 6543): provado contra PgBouncer
// 1.24.1 local — após COMMIT + devolução da sessão, outra conexão pega
// o MESMO lock (ver ETAPA3-5-VERIFICACAO.md, ajuste da trava).
// O lease funciona igual por pooler, conexão direta ou outro driver:
// não depende de estado de sessão nenhum. Ver docs/DECISOES.md.
// ---------------------------------------------------------------------------

// Id da única linha da trava em ingest_lock (migration 004).
const INGEST_LOCK_ID = 1;

// Validade do lease em segundos (env INGEST_LOCK_LEASE_SECONDS, padrão
// 600 = 10 min). Margem ~5x sobre a rodada mais longa medida (~121s):
// uma rodada lenta nunca deveria ver o lease expirar no meio; se
// expirar, uma segunda rodada pode começar — o dedup (ON CONFLICT) torna
// a ingestão dupla benigna, e o caso fica registrado no log/decisão.
function ingestLockLeaseSeconds(): number {
  const raw = Number.parseInt(process.env.INGEST_LOCK_LEASE_SECONDS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 600;
}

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
// lease no banco). lastRun guarda o resumo da última rodada
// terminada, para GET /ingestion/status.
let currentRun: { runId: string; startedAt: string } | null = null;
let lastRun: IngestRunRecord | null = null;

interface IngestLockHolder {
  run_id: string | null;
  started_at: string | null;
  locked_until: string | null;
}

type LockAcquireResult =
  | { acquired: true }
  | { acquired: false; holder: IngestLockHolder | null };

/**
 * Tenta o lease da ingestão: UM UPDATE atômico (sem transação aberta).
 * A condição `locked_until IS NULL OR locked_until < now()` faz a
 * aquisição e a retomada de lease expirado no mesmo statement — duas
 * aquisições simultâneas não conseguem ganhar a mesma linha (o UPDATE
 * é atômico por linha). `now()` é o relógio do Postgres nas duas
 * pontas (aquisição e expiração), então não há skew relógio app/banco.
 * Se a linha da trava não existir (migration 004 não aplicada), o
 * UPDATE afeta 0 linhas e o SELECT do dono volta vazio: lança erro em
 * vez de fingir que travou — o handler responde 500.
 */
async function tryAcquireIngestLock(runId: string): Promise<LockAcquireResult> {
  const leaseSeconds = ingestLockLeaseSeconds();
  const acquired = await pool.query<{ id: number }>(
    `UPDATE ingest_lock
        SET run_id = $1, started_at = now(),
            locked_until = now() + ($2 || ' seconds')::interval,
            updated_at = now()
      WHERE id = $3 AND (locked_until IS NULL OR locked_until < now())
      RETURNING id`,
    [runId, String(leaseSeconds), INGEST_LOCK_ID],
  );
  if ((acquired.rowCount ?? 0) > 0) return { acquired: true };
  const { rows } = await pool.query<IngestLockHolder>(
    'SELECT run_id, started_at, locked_until FROM ingest_lock WHERE id = $1',
    [INGEST_LOCK_ID],
  );
  if (rows.length === 0) {
    throw new Error('ingest_lock sem linha 1: rode a migration 004');
  }
  return { acquired: false, holder: rows[0] };
}

/**
 * Libera o lease — só se eu ainda for o dono (WHERE run_id = $1): se
 * o meu lease expirou e outro dono assumiu, não toco no lease dele.
 * Sempre chamada no finally da rodada, com erro ou sem.
 */
async function releaseIngestLock(runId: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE ingest_lock
          SET run_id = NULL, started_at = NULL, locked_until = NULL,
              updated_at = now()
        WHERE id = $1 AND run_id = $2`,
      [INGEST_LOCK_ID, runId],
    );
  } catch (err) {
    app.log.error({ err, msg: 'ingest_lock_release_error', run_id: runId });
  }
}

async function runIngestInBackground(
  runId: string,
  startedAt: string,
): Promise<void> {
  // Aviso quando a rodada passa da metade do lease (padrão 300s): se a
  // rodada se aproximar da validade do lease, outra rodada pode assumir
  // quando ele expirar — o aviso no log deixa o caso visível antes que
  // isso aconteça. O timer dispara durante a rodada (não só no fim) e é
  // cancelado no finally; unref para não segurar o processo.
  const leaseSeconds = ingestLockLeaseSeconds();
  const halfLeaseMs = (leaseSeconds * 1000) / 2;
  const startedAtMs = Date.now();
  const halfLeaseTimer = setTimeout(() => {
    app.log.warn({
      msg: 'ingest_run_exceeds_half_lease',
      run_id: runId,
      lease_seconds: leaseSeconds,
      half_lease_ms: halfLeaseMs,
      elapsed_ms: Date.now() - startedAtMs,
    });
  }, halfLeaseMs);
  halfLeaseTimer.unref?.();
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
      duration_ms: Date.now() - startedAtMs,
      lease_seconds: leaseSeconds,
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
    clearTimeout(halfLeaseTimer);
    if (currentRun?.runId === runId) currentRun = null;
    // Liberação explícita do lease (só se eu ainda for o dono). Se o
    // processo morrer antes daqui, o lease expira sozinho.
    await releaseIngestLock(runId);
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
  // aguardava o lease. A trava de verdade continua sendo o lease no
  // banco (vale entre processos); esta reserva só ordena as chamadas
  // dentro deste processo.
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  currentRun = { runId, startedAt };
  let acquired: LockAcquireResult;
  try {
    acquired = await tryAcquireIngestLock(runId);
  } catch (err) {
    currentRun = null;
    request.log.error({ err, msg: 'ingest_lock_error' });
    return reply.code(500).send({ error: 'falha ao travar ingestao' });
  }
  if (!acquired.acquired) {
    // Outra instância/processo detém o lease entre a checagem em memória
    // e a aquisição: há rodada em curso, sem iniciar outra. O lease é
    // dado confirmado, então o 409 carrega o run_id do dono — inclusive
    // de outra instância.
    currentRun = null;
    const holder = acquired.holder;
    return reply.code(409).send({
      error: 'ingestao em andamento',
      ...(holder?.run_id ? { run_id: holder.run_id } : {}),
      ...(holder?.started_at ? { started_at: holder.started_at } : {}),
      ...(holder?.locked_until ? { locked_until: holder.locked_until } : {}),
    });
  }
  void runIngestInBackground(runId, startedAt);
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
      // ?? 0: mocks antigos de runIngest (testes) não têm o campo.
      skippedTooOld: acc.skippedTooOld + (r.skippedTooOld ?? 0),
      errors: acc.errors + (r.error ? 1 : 0),
      skipped: acc.skipped + (r.skipped ? 1 : 0),
    }),
    { fetched: 0, inserted: 0, duplicates: 0, duplicatesUrl: 0, duplicatesTitle: 0, clustered: 0, skippedTooOld: 0, errors: 0, skipped: 0 },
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
// Artigos needs_review (score 30–49) NÃO entram no feed público — nem
// como representantes nem como membros; clusters que ficam vazios após
// o filtro somem do feed. A flag continua em GET /ingestion/status
// (contagem), em GET /clusters/:id e nos logs.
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

// Variante do feed público: artigos needs_review (score 30–49) NÃO entram
// — nem no agregado (max_relevance / latest_published_at), nem como
// representante. Um cluster só com needs_review some do feed (não há
// agregado para ele). GET /clusters/:id usa a variante sem filtro:
// o detalhe continua mostrando a flag needs_review por artigo.
const CLUSTER_LIST_SQL_FEED = `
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
       WHERE NOT COALESCE(sc.needs_review, false)
       GROUP BY ac.cluster_id
    ) agg ON agg.cluster_id = c.id
    JOIN LATERAL (
      SELECT a.id AS article_id, sc.primary_category
        FROM article_clusters ac2
        JOIN articles a ON a.id = ac2.article_id
        LEFT JOIN article_scores sc ON sc.article_id = a.id
       WHERE ac2.cluster_id = c.id
         AND NOT COALESCE(sc.needs_review, false)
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
    `${CLUSTER_LIST_SQL_FEED} WHERE ${where.join(' AND ')}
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
         AND NOT COALESCE(sc.needs_review, false)
       ORDER BY COALESCE(sc.relevance_score, 0) DESC, a.published_at DESC NULLS LAST`,
      [row.id],
    );
    // Defesa: se o filtro esvaziou o cluster, ele some do feed (o
    // agregado filtrado já garante isso; aqui é só cinturão duplo).
    if (members.length === 0) continue;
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
