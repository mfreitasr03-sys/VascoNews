// server.ts — API HTTP (Fastify) da Etapa 1.
//
// Expõe título, trecho curto (<=280 chars), miniatura, fonte, data e
// link original — e, SOMENTE para o artigo republicado integralmente
// (migration 007/009, base art. 46, I, a da Lei 9.610/98, com
// republicado_integral = true e base registrada), o texto completo
// (`full_text`), o autor original e a base. Nunca o `raw` do feed.
// Todas as respostas carregam o header de disclaimer (projeto
// independente, sem vínculo oficial com o Club de Regatas Vasco da
// Gama).

import 'dotenv/config';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { loadConfig } from './config.js';
import { getPool, closePool } from './db.js';
import { withDeadlockRetry } from './db-retry.js';
import { Cache } from './cache.js';
import { loadIntelligenceConfig } from './intelligence/config.js';
import { runIngest, type IngestStats } from './ingest/run.js';
import { displayPrimarySource } from './ingest/fonte.js';
import { fetchFullTextForVisible, type FullTextStats } from './ingest/fulltext.js';
import { classifyUnscored } from './intelligence/run.js';
import { classifyUnscoredVideos } from './intelligence/videos.js';
import {
  enrichUnenrichedVideos,
  loadYoutubeApiConfig,
} from './ingest/youtube-api.js';
import { loadYoutubeChannels } from './ingest/youtube-channels.js';
import {
  tryAcquireIngestLock,
  releaseIngestLock,
  ingestLockLeaseSeconds,
  type LockAcquireResult,
} from './ingest/lock.js';
import { runBackfills, getBackfillStatus } from './backfill.js';
import {
  ARTICLE_NOT_TAKEN_DOWN_SQL,
  VIDEO_NOT_TAKEN_DOWN_SQL,
  countActiveTakedowns,
  listTakedowns,
  registerTakedown,
  resolveContentRef,
  revokeTakedown,
} from './ingest/takedowns.js';
import {
  SupabaseAuthNotConfigured,
  supabaseAuthConfigured,
  verifySupabaseToken,
  type SupabaseUser,
} from './bolao/auth.js';
import {
  getBolaoSyncStatus,
  type BolaoSyncSummary,
} from './bolao/sync.js';
import { syncBolaoFerj } from './bolao/sync-ferj.js';
import { getFerjUsage } from './bolao/ferj.js';
import { getApiFootballUsage } from './bolao/api-football.js';
import { openBolaoEdition, closeBolaoEdition } from './bolao/editions.js';
import {
  deletePushSubscription,
  dispatchPushNotifications,
  loadPushConfig,
  upsertPushSubscription,
  validatePushSubscription,
  type PushDispatchStats,
} from './push.js';
import {
  createMovimentacao,
  listAdminMercado,
  listPublicMercado,
  setMovimentacaoActive,
  updateMovimentacao,
  validateMercadoInput,
} from './mercado.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export const DISCLAIMER =
  'Projeto independente, sem vinculo oficial com o Club de Regatas Vasco da Gama';

const config = loadConfig();
const pool = getPool(config.databaseUrl);
const cache = new Cache(config.redisUrl);
const intelConfig = loadIntelligenceConfig();

// Cache de leitura (P0-B1/B5): TTL de 60 s, sem invalidação adicional
// nesta PR — o MESMO padrão já usado em /articles e /videos. Limitação
// de frescor documentada: um artigo/cluster novo pode levar até 60 s
// para aparecer no /feed, /sources e /categories; a invalidação por
// evento (ex.: ao fim de uma rodada de ingestão) fica para uma PR
// futura. Não há dado privado aqui: as três rotas são públicas e só de
// leitura, então a mesma chave serve para todos os usuários.
export const CACHE_TTL_SECONDS = 60;

const app = Fastify({ logger: true });

app.addHook('onSend', async (_request, reply, payload) => {
  void reply.header('X-Vasco365-Disclaimer', DISCLAIMER);
  // Alias legado (nome antigo do portal), mantido para compatibilidade.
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
  reply.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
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
  // Republicação integral (migration 007): só existem quando o
  // artigo foi republicado na íntegra; nos demais, NULL/false.
  full_text: string | null;
  original_author: string | null;
  republication_basis: string | null;
  republicado_integral: boolean;
  // Fonte primária (migration 010, só Netvasco): chave do veículo
  // original ("ge" | "x" | "lance" | "uol" | "gazeta") + marcador
  // "Fonte:" completo. Opcionais: mocks antigos não os trazem.
  primary_source?: string | null;
  primary_source_raw?: string | null;
  // Post original do X (migration 016, só fonte primária "x"): URL
  // canônica + tem vídeo. Opcionais: mocks antigos não os trazem.
  x_post_url?: string | null;
  x_has_video?: boolean | null;
}

/**
 * Fonte como o leitor deve vê-la (regra do Marlon, 2026-12-09):
 * artigos vindos do Netvasco exibem APENAS a fonte primária (o
 * veículo original — GE, X, Lance!, UOL, Gazeta Esportiva), nunca
 * "Netvasco". O source_id interno continua netvasco; só a exibição
 * usa a primária. Nas demais fontes, é a fonte da ingestão.
 */
export function displaySourceOf(row: ArticleRow): { slug: string; name: string } {
  if (row.primary_source) {
    return {
      slug: row.primary_source,
      name: displayPrimarySource(row.primary_source) ?? row.primary_source,
    };
  }
  return { slug: row.source_slug, name: row.source_name };
}

export function toPublicArticle(row: ArticleRow) {
  return {
    id: row.id,
    title: row.title,
    excerpt: row.excerpt,
    image_url: row.image_url,
    published_at: row.published_at,
    url: row.url,
    source: displaySourceOf(row),
    category: row.category_slug
      ? { slug: row.category_slug, name: row.category_name }
      : null,
    // Fonte primária (só Netvasco): o veículo original exibido, para
    // o front não precisar adivinhar — é o mesmo nome de `source`
    // quando presente. Artigos de outras fontes não trazem a chave.
    ...(row.primary_source
      ? { primary_source: displayPrimarySource(row.primary_source) ?? row.primary_source }
      : {}),
    // Post original do X (só fonte primária "x", migration 016):
    // referência para o front exibir pelo EMBED OFICIAL do X
    // (blockquote.twitter-tweet + widgets.js) — inclusive o vídeo
    // quando has_video = true. Nunca baixamos nem hospedamos o
    // vídeo; o player é do X. Artigos sem post referenciado não
    // trazem a chave.
    ...(row.x_post_url
      ? { x_post: { url: row.x_post_url, has_video: row.x_has_video ?? false } }
      : {}),
    // Texto completo SÓ para o artigo republicado integralmente
    // (republicado_integral = true, com base registrada): nos demais
    // a chave nem aparece na resposta — a API nunca vaza um
    // full_text que não deveria ser exibido.
    ...(row.republicado_integral
      ? {
          full_text: row.full_text,
          original_author: row.original_author,
          republication_basis: row.republication_basis,
          republicado_integral: true,
        }
      : {}),
    disclaimer: DISCLAIMER,
  };
}

const ARTICLE_SELECT = `
  SELECT a.id, a.title, a.excerpt, a.image_url, a.published_at, a.url,
         s.slug AS source_slug, s.name AS source_name,
         c.slug AS category_slug, c.name AS category_name,
         a.full_text, a.original_author, a.republication_basis, a.republicado_integral,
         a.primary_source, a.primary_source_raw, a.x_post_url, a.x_has_video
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
         a.full_text, a.original_author, a.republication_basis, a.republicado_integral,
         a.primary_source, a.primary_source_raw, a.x_post_url, a.x_has_video,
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
// Web Push — assinaturas anônimas por aparelho (migration 017,
// src/push.ts). Contrato com o front (etapa seguinte, outro chat):
//   GET    /push/vapid-public-key  -> { public_key } | 503 sem VAPID
//   POST   /push/subscriptions     -> PushSubscriptionJSON do
//          navegador { endpoint, keys: { p256dh, auth } } (+
//          user_agent opcional); 201 criado / 200 atualizado
//   DELETE /push/subscriptions     -> { endpoint }; 200 { ok, removed }
// Aliases /api/... como nas demais rotas. Sem VAPID configurado no
// ambiente, os três respondem 503 — o front nem oferece o botão.
// A chave PRIVADA nunca sai do ambiente; só a pública é exposta.
// ---------------------------------------------------------------------------

function pushNotConfigured(reply: FastifyReply) {
  return reply
    .code(503)
    .send({ error: 'notificacoes nao configuradas (VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY ausentes)' });
}

async function handlePushPublicKey(_request: FastifyRequest, reply: FastifyReply) {
  const { vapid } = loadPushConfig();
  if (!vapid) return pushNotConfigured(reply);
  return { public_key: vapid.publicKey };
}

async function handlePushSubscribe(request: FastifyRequest, reply: FastifyReply) {
  const { vapid } = loadPushConfig();
  if (!vapid) return pushNotConfigured(reply);
  const parsed = validatePushSubscription(request.body);
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  const userAgent = request.headers['user-agent'];
  const { id, created } = await upsertPushSubscription(pool, {
    ...parsed.value,
    userAgent: parsed.value.userAgent ?? (typeof userAgent === 'string' ? userAgent.slice(0, 512) : null),
  });
  return reply.code(created ? 201 : 200).send({ ok: true, id, created });
}

async function handlePushUnsubscribe(request: FastifyRequest, reply: FastifyReply) {
  const { vapid } = loadPushConfig();
  if (!vapid) return pushNotConfigured(reply);
  const body = (request.body ?? {}) as Record<string, unknown>;
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint) return reply.code(400).send({ error: 'endpoint invalido' });
  const removed = await deletePushSubscription(pool, endpoint);
  return { ok: true, removed };
}

app.get('/push/vapid-public-key', handlePushPublicKey);
app.get('/api/push/vapid-public-key', handlePushPublicKey);
app.post('/push/subscriptions', handlePushSubscribe);
app.post('/api/push/subscriptions', handlePushSubscribe);
app.delete('/push/subscriptions', handlePushUnsubscribe);
app.delete('/api/push/subscriptions', handlePushUnsubscribe);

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

// Trava da ingestão (lease): vive em src/ingest/lock.ts (PR E) — o
// backfill pós-listen usa a MESMA trava, então o código é compartilhado.

interface IngestRunRecord {
  run_id: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'done' | 'error';
  ingest?: ReturnType<typeof summarizeIngest>;
  classification?: Awaited<ReturnType<typeof classifyUnscored>> & {
    videos?: Awaited<ReturnType<typeof classifyUnscoredVideos>>;
    enrichment?: Awaited<ReturnType<typeof enrichUnenrichedVideos>>;
    fulltext?: FullTextStats;
    push?: PushDispatchStats | { error: string };
  } | { error: string };
  error?: string;
}

// Rodada em curso NESTE processo (atalho rápido; a trava de verdade é o
// lease no banco). lastRun guarda o resumo da última rodada
// terminada, para GET /ingestion/status.
let currentRun: { runId: string; startedAt: string } | null = null;
let lastRun: IngestRunRecord | null = null;

// (lease: tryAcquireIngestLock / releaseIngestLock em src/ingest/lock.ts)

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
    // Etapa 3.7 — vídeos: classificação (só regras, idempotente) e
    // enriquecimento via Data API (só com YOUTUBE_API_KEY; sem chave,
    // ZERO chamadas). Best-effort, como a classificação de artigos:
    // cada fase tem seu try/catch e nunca derruba a rodada.
    if (classification && !('error' in classification)) {
      // Web Push (prioridade do Marlon: mercado da bola, depois
      // pré-jogo): dispara logo depois da classificação — só então
      // categoria principal e relevância existem. Best-effort, como
      // as fases abaixo: sem VAPID no ambiente fica desligado com
      // log claro (src/push.ts); falha nunca derruba a rodada.
      try {
        classification.push = await dispatchPushNotifications(pool, {
          feedCutoff: intelConfig.relevance.feed_cutoff,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        app.log.error({ err, msg: 'ingest_push_error', run_id: runId });
        classification.push = { error: msg };
      }
      try {
        classification.videos = await classifyUnscoredVideos(pool);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        app.log.error({ err, msg: 'ingest_classify_videos_error', run_id: runId });
        classification.videos = { total: 0, classified: 0, ambiguous: 0, skipped: 0 };
      }
      try {
        const ytCfg = loadYoutubeApiConfig();
        classification.enrichment = await enrichUnenrichedVideos(pool, config.youtubeApiKey, {
          limitUnits: ytCfg.dailyQuotaLimitUnits,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        app.log.error({ err, msg: 'ingest_enrich_videos_error', run_id: runId });
        classification.enrichment = {
          enriched: 0, calls: 0, quotaUsed: 0,
          skippedNoKey: false, skippedNoQuota: false, error: msg,
        };
      }
      // Matéria completa (art. 46, I, a — migration 009): coleta do
      // texto completo das matérias visíveis sem ele, depois da
      // classificação (só o score decide quem é visível). Best-effort,
      // como as fases acima: nunca derruba a rodada.
      try {
        classification.fulltext = await fetchFullTextForVisible(pool);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        app.log.error({ err, msg: 'ingest_fulltext_error', run_id: runId });
        classification.fulltext = {
          attempted: 0, ok: 0, failed: 0, skippedRobots: 0, skippedTakedown: 0,
          durationMs: 0, error: msg,
        };
      }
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
      videos_classified:
        (classification as { videos?: { classified?: number } })?.videos?.classified ?? null,
      videos_enriched:
        (classification as { enrichment?: { enriched?: number } })?.enrichment?.enriched ?? null,
      fulltext_ok:
        (classification as { fulltext?: { ok?: number } })?.fulltext?.ok ?? null,
      fulltext_failed:
        (classification as { fulltext?: { failed?: number } })?.fulltext?.failed ?? null,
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
    await releaseIngestLock(pool, runId);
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
    acquired = await tryAcquireIngestLock(pool, runId);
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
      skippedTakedown: acc.skippedTakedown + (r.skippedTakedown ?? 0),
      skippedFonte: acc.skippedFonte + (r.skippedFonte ?? 0),
      errors: acc.errors + (r.error ? 1 : 0),
      skipped: acc.skipped + (r.skipped ? 1 : 0),
    }),
    { fetched: 0, inserted: 0, duplicates: 0, duplicatesUrl: 0, duplicatesTitle: 0, clustered: 0, skippedTooOld: 0, skippedTakedown: 0, skippedFonte: 0, errors: 0, skipped: 0 },
  );
  return { summary, sources: results };
}

app.post('/ingest', handleIngest);
app.post('/api/ingest', handleIngest);

async function listSources(_request: FastifyRequest, reply: FastifyReply) {
  const cacheKey = 'sources';
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }
  const { rows } = await pool.query(
    'SELECT slug, name, type, site_url, active FROM sources ORDER BY name',
  );
  const body = { sources: rows };
  await cache.set(cacheKey, JSON.stringify(body), CACHE_TTL_SECONDS);
  reply.header('X-Cache', 'MISS');
  return body;
}

app.get('/api/sources', listSources);
app.get('/sources', listSources);

// Status da ingestão: última coleta por fonte, com sucesso/falha e last_error.
// É o painel de monitoramento de fontes quebradas da Etapa 1.
// PR (A): inclui também a rodada em curso (current_run), o resumo da
// última rodada terminada (last_run: ingestão + classificação) e a
// contagem de artigos marcados para revisão (review.needs_review, score
// 30–49). A contagem é best-effort: se a migration 003 ainda não rodou
// (coluna needs_review ausente), vem null em vez de quebrar o endpoint.
// PR (E): inclui o progresso dos backfills pós-listen (backfill:
// status 'idle'|'running'|'done'|'skipped'|'error' + fases de
// classificação e clusters). Estado em memória, como current_run/last_run.
app.get('/ingestion/status', async () => {
  // P0-B4 + política editorial: as cinco consultas são independentes
  // e rodam em paralelo (Promise.all). Cada uma é best-effort por
  // desenho: a falha de uma não derruba as demais — needs_review,
  // videos e takedowns viram null, como antes; só a consulta de
  // sources (o núcleo do endpoint) ainda propaga o erro, como antes.
  const sourcesPromise = pool.query(
    `SELECT slug, name, type, active, fetch_interval_minutes,
            last_fetched_at, last_error,
            CASE WHEN last_error IS NULL AND last_fetched_at IS NOT NULL THEN 'ok'
                 WHEN last_fetched_at IS NULL THEN 'never_fetched'
                 ELSE 'error' END AS status
       FROM sources ORDER BY name`,
  );
  const needsReviewPromise = (async (): Promise<number | null> => {
    try {
      const review = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM article_scores WHERE needs_review',
      );
      return Number(review.rows[0]?.count ?? 0);
    } catch {
      return null;
    }
  })();
  // Etapa 3.7 — contagem de vídeos: total no banco, visíveis no
  // /videos (score >= corte) e canais configurados. Best-effort, como
  // needs_review: se a migration 006 ainda não rodou, vem null.
  const videosPromise = (async (): Promise<{
    total: number;
    visible: number;
    channels: number;
  } | null> => {
    try {
      const [total, visible] = await Promise.all([
        pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM videos'),
        pool.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM videos v
            JOIN video_scores vs ON vs.video_id = v.id
           WHERE vs.relevance_score >= $1`,
          [intelConfig.relevance.feed_cutoff],
        ),
      ]);
      return {
        total: Number(total.rows[0]?.count ?? 0),
        visible: Number(visible.rows[0]?.count ?? 0),
        channels: loadYoutubeChannels().length,
      };
    } catch {
      return null;
    }
  })();
  // Política editorial — retiradas ativas (migration 007).
  // Best-effort, como needs_review: se a migration ainda não rodou,
  // vem null em vez de quebrar o endpoint.
  const takedownsPromise = (async (): Promise<{ active: number } | null> => {
    try {
      return { active: await countActiveTakedowns(pool) };
    } catch {
      return null;
    }
  })();
  const [{ rows }, needsReview, videos, takedowns] = await Promise.all([
    sourcesPromise,
    needsReviewPromise,
    videosPromise,
    takedownsPromise,
  ]);
  const ok = rows.filter((r) => r.status === 'ok').length;
  const errors = rows.filter((r) => r.status === 'error').length;
  return {
    sources: rows,
    summary: { total: rows.length, ok, errors },
    review: { needs_review: needsReview },
    videos,
    takedowns,
    current_run: currentRun
      ? { run_id: currentRun.runId, started_at: currentRun.startedAt, status: 'running' }
      : null,
    last_run: lastRun,
    backfill: getBackfillStatus(),
  };
});

async function listCategories(_request: FastifyRequest, reply: FastifyReply) {
  const cacheKey = 'categories';
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }
  const { rows } = await pool.query('SELECT slug, name FROM categories ORDER BY name');
  const body = { categories: rows };
  await cache.set(cacheKey, JSON.stringify(body), CACHE_TTL_SECONDS);
  reply.header('X-Cache', 'MISS');
  return body;
}

app.get('/api/categories', listCategories);

// Etapa 3: alias sem /api — as demais rotas têm os dois formatos e o
// README documenta GET /categories; o app usa /categories.
app.get('/categories', listCategories);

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

  // Política editorial: conteúdo com retirada ativa some de TODAS
  // as áreas públicas — o filtro é incondicional, não um parâmetro.
  const where: string[] = [ARTICLE_NOT_TAKEN_DOWN_SQL];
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
    `${ARTICLE_SELECT} WHERE a.id = $1 AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}`,
    [id],
  );
  if (!rows[0]) return reply.code(404).send({ error: 'artigo nao encontrado' });
  return toPublicArticle(rows[0]);
});

app.get('/articles/:id', async (request, reply) => {
  const { id } = request.params as { id: string };
  const { rows } = await pool.query<ArticleRow>(
    `${ARTICLE_SELECT} WHERE a.id = $1 AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}`,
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
       AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
     ORDER BY a.published_at DESC NULLS LAST, a.id DESC
     LIMIT 20`,
    [id],
  );
  if (rows.length === 0) {
    const exists = await pool.query(
      `SELECT 1 FROM articles a WHERE a.id = $1 AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}`,
      [id],
    );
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
       WHERE ${ARTICLE_NOT_TAKEN_DOWN_SQL}
       GROUP BY ac.cluster_id
    ) agg ON agg.cluster_id = c.id
    JOIN LATERAL (
      SELECT a.id AS article_id, sc.primary_category
        FROM article_clusters ac2
        JOIN articles a ON a.id = ac2.article_id
        LEFT JOIN article_scores sc ON sc.article_id = a.id
       WHERE ac2.cluster_id = c.id
         AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
       ORDER BY COALESCE(sc.relevance_score, 0) DESC,
                a.published_at ASC NULLS LAST, a.id ASC
       LIMIT 1
    ) rep ON true`;

// Variante do feed público: artigos needs_review (score 30–49) NÃO entram
// — nem no agregado (max_relevance / latest_published_at), nem como
// representante. Um cluster só com needs_review some do feed (não há
// linha no `ranked` para ele). GET /clusters/:id usa a variante sem
// filtro: o detalhe continua mostrando a flag needs_review por artigo.
//
// P0-B3: a query de lista não roda mais o LATERAL do representante
// para todos os clusters antes do LIMIT (na medição, o LATERAL
// executava 1x por cluster com score >= corte, mesmo com limit=1).
// Uma única varredura calcula agregado + representante (ROW_NUMBER)
// por cluster; o ORDER BY ... LIMIT roda sobre ela e só as linhas
// da página saem. Semântica idêntica à anterior: mesmo representante
// (score DESC, published_at ASC, id ASC), mesmo corte, mesmo filtro
// de categoria antes do LIMIT, mesmo cursor. O WHERE dinâmico e o
// LIMIT entram no CTE `page` (ver listFeed).
const CLUSTER_LIST_SQL_FEED_HEAD = `
  WITH ranked AS (
    SELECT ac.cluster_id,
           a.id AS article_id, sc.primary_category,
           MAX(a.published_at) OVER (PARTITION BY ac.cluster_id) AS latest_published_at,
           MAX(COALESCE(sc.relevance_score, 0)) OVER (PARTITION BY ac.cluster_id) AS max_relevance,
           ROW_NUMBER() OVER (
             PARTITION BY ac.cluster_id
             ORDER BY COALESCE(sc.relevance_score, 0) DESC,
                      a.published_at ASC NULLS LAST, a.id ASC
           ) AS rn
      FROM article_clusters ac
      JOIN articles a ON a.id = ac.article_id
      LEFT JOIN article_scores sc ON sc.article_id = a.id
     WHERE NOT COALESCE(sc.needs_review, false)
       AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
  ),
  page AS (
    SELECT c.id, c.title, c.summary,
           r.latest_published_at, r.max_relevance,
           r.article_id AS rep_article_id, r.primary_category AS rep_category
      FROM clusters c
      JOIN ranked r ON r.cluster_id = c.id AND r.rn = 1
     WHERE `;

async function listFeed(request: FastifyRequest, reply: FastifyReply) {
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const category = query.category;
  const cursor = query.cursor ? decodeFeedCursor(query.cursor) : null;
  if (query.cursor && !cursor) {
    return reply.code(400).send({ error: 'cursor invalido' });
  }
  const cutoff = intelConfig.relevance.feed_cutoff;

  // P0-B1: cache do feed no mesmo padrão de /articles e /videos
  // (TTL 60 s, sem invalidação adicional — ver CACHE_TTL_SECONDS).
  // A chave inclui todos os parâmetros que mudam a resposta: a
  // categoria filtra o representante, o limit muda o tamanho da
  // página e o cursor muda a página. O corte de relevância é fixo
  // por configuração e não entra na chave.
  const cacheKey = `feed:${category ?? ''}:${limit}:${query.cursor ?? ''}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }

  const where: string[] = ['r.max_relevance >= $1'];
  const params: unknown[] = [cutoff];
  if (category) {
    params.push(category);
    where.push(`r.primary_category = $${params.length}`);
  }
  if (cursor) {
    params.push(cursor.latestPublishedAt, cursor.maxRelevance, cursor.id);
    where.push(
      `(r.latest_published_at, r.max_relevance, c.id) < ($${params.length - 2}, $${params.length - 1}, $${params.length})`,
    );
  }
  params.push(limit + 1);
  // P0-B3: o WHERE e o LIMIT vivem dentro do CTE `page` — o
  // representante já vem da varredura única do `ranked`, então o
  // SELECT externo só reordena as linhas da página.
  const { rows } = await pool.query<ClusterCardRow>(
    `${CLUSTER_LIST_SQL_FEED_HEAD}${where.join(' AND ')}
     ORDER BY r.latest_published_at DESC NULLS LAST, r.max_relevance DESC, c.id DESC
     LIMIT $${params.length}
    )
    SELECT p.id, p.title, p.summary,
           p.latest_published_at, p.max_relevance,
           p.rep_article_id, p.rep_category
      FROM page p
     ORDER BY p.latest_published_at DESC NULLS LAST, p.max_relevance DESC, p.id DESC`,
    params,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  // P0-B2: os membros da página inteira vêm numa única query
  // (antes: 1 query por cluster, em await sequencial — ~175 ms por
  // cluster em produção). O cluster de cada linha vem em
  // member_cluster_id; o agrupamento em memória preserva a ordem
  // por cluster (score DESC, published_at DESC). O EXISTS evita
  // multiplicar a linha caso um artigo venha a pertencer a mais de
  // um cluster (o vínculo é 1:1 por construção, mas a query fica
  // correta mesmo se isso mudar). Página vazia não consulta.
  const membersByCluster = new Map<string, ClusterMemberRow[]>();
  if (page.length > 0) {
    const { rows: memberRows } = await pool.query<
      ClusterMemberRow & { member_cluster_id: string }
    >(
      `SELECT m.*, acl.cluster_id AS member_cluster_id
         FROM (
           ${ARTICLE_SELECT_WITH_SCORE}
          WHERE EXISTS (
            SELECT 1 FROM article_clusters acl0
             WHERE acl0.article_id = a.id AND acl0.cluster_id = ANY($1)
          )
            AND NOT COALESCE(sc.needs_review, false)
            AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
         ) m
         JOIN article_clusters acl ON acl.article_id = m.id
        WHERE acl.cluster_id = ANY($1)
        ORDER BY acl.cluster_id, m.relevance_score DESC, m.published_at DESC NULLS LAST`,
      [page.map((r) => r.id)],
    );
    for (const m of memberRows) {
      const list = membersByCluster.get(m.member_cluster_id);
      if (list) list.push(m);
      else membersByCluster.set(m.member_cluster_id, [m]);
    }
  }

  const clusters = [];
  for (const row of page) {
    // Defesa: se o filtro esvaziou o cluster, ele some do feed (o
    // agregado filtrado já garante isso; aqui é só cinturão duplo).
    const members = membersByCluster.get(row.id) ?? [];
    if (members.length === 0) continue;
    const rep = members.find((m) => m.id === row.rep_article_id) ?? members[0];
    const sources = [...new Map(members.map((m) => { const d = displaySourceOf(m); return [d.slug, d]; })).values()];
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
        source: displaySourceOf(m),
        ...(m.primary_source
          ? { primary_source: displayPrimarySource(m.primary_source) ?? m.primary_source }
          : {}),
        ...(m.x_post_url
          ? { x_post: { url: m.x_post_url, has_video: m.x_has_video ?? false } }
          : {}),
      })),
    });
  }
  const last = page[page.length - 1];
  const body = {
    clusters,
    next_cursor:
      hasMore && last
        ? encodeFeedCursor(last.latest_published_at, last.max_relevance, last.id)
        : null,
  };
  await cache.set(cacheKey, JSON.stringify(body), CACHE_TTL_SECONDS);
  reply.header('X-Cache', 'MISS');
  return body;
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
       AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
     ORDER BY COALESCE(sc.relevance_score, 0) DESC, a.published_at DESC NULLS LAST`,
    [id],
  );
  const rep = members.find((m) => m.id === row.rep_article_id) ?? members[0];
  const sources = [...new Map(members.map((m) => { const d = displaySourceOf(m); return [d.slug, d]; })).values()];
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
      source: displaySourceOf(m),
      ...(m.primary_source
        ? { primary_source: displayPrimarySource(m.primary_source) ?? m.primary_source }
        : {}),
      ...(m.x_post_url
        ? { x_post: { url: m.x_post_url, has_video: m.x_has_video ?? false } }
        : {}),
      category: m.category_slug ? { slug: m.category_slug, name: m.category_name } : null,
    })),
  };
}

app.get('/clusters/:id', getCluster);
app.get('/api/clusters/:id', getCluster);

// ---------------------------------------------------------------------------
// Etapa 3.7 — vídeos.
//
// GET /videos: vídeos dos canais do YouTube (tabela `videos`), com o
// mesmo corte de relevância das notícias (score >= feed_cutoff;
// abaixo do corte o vídeo some da lista, mas NÃO é apagado) e a
// mesma paginação por cursor (published_at|id). Filtros:
//   ?channel=<slug-do-canal>  (ex.: vasco-tv, canal-do-pedrosa)
//   ?category=<slug>          (categoria principal do vídeo)
//   ?live=true|false          (só ao vivo / só não ao vivo)
//   ?limit=<1..100>           (padrão 20)
// GET /videos/:id: detalhe — aceita o id interno (UUID) ou o video_id
// do YouTube (11 caracteres). A resposta traz só título, descrição
// curta, miniatura (só a URL), canal, data, duração, ao-vivo, embed
// permitido e link original (+ embed_url oficial do YouTube) — nunca
// download nem hospedagem do vídeo.
// ---------------------------------------------------------------------------

interface VideoRow {
  id: string;
  video_id: string;
  title: string;
  description: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  published_at: string | null;
  is_live: boolean | null;
  embed_allowed: boolean | null;
  url: string;
  channel_slug: string;
  channel_name: string;
  channel_id: string;
  category_slug: string | null;
  category_name: string | null;
  relevance_score: number | null;
}

export function toPublicVideo(row: VideoRow) {
  return {
    id: row.id,
    video_id: row.video_id,
    title: row.title,
    description: row.description,
    thumbnail_url: row.thumbnail_url,
    duration_seconds: row.duration_seconds,
    published_at: row.published_at,
    is_live: row.is_live,
    embed_allowed: row.embed_allowed,
    url: row.url,
    embed_url: `https://www.youtube.com/embed/${row.video_id}`,
    channel: { slug: row.channel_slug, name: row.channel_name, channel_id: row.channel_id },
    category: row.category_slug
      ? { slug: row.category_slug, name: row.category_name }
      : null,
    relevance_score: row.relevance_score,
    disclaimer: DISCLAIMER,
  };
}

const VIDEO_SELECT = `
  SELECT v.id, v.video_id, v.title, v.description, v.thumbnail_url,
         v.duration_seconds, v.published_at, v.is_live, v.embed_allowed, v.url,
         v.channel_slug, v.channel_name, v.channel_id,
         c.slug AS category_slug, c.name AS category_name,
         COALESCE(vs.relevance_score, 0) AS relevance_score
    FROM videos v
    LEFT JOIN video_scores vs ON vs.video_id = v.id
    LEFT JOIN categories c ON c.slug = vs.primary_category`;

async function listVideos(request: FastifyRequest, reply: FastifyReply) {
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const channel = query.channel;
  const category = query.category;
  const liveRaw = query.live;
  let live: boolean | null = null;
  if (liveRaw !== undefined) {
    if (liveRaw === 'true') live = true;
    else if (liveRaw === 'false') live = false;
    else return reply.code(400).send({ error: 'live deve ser true ou false' });
  }
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor && !cursor) {
    return reply.code(400).send({ error: 'cursor invalido' });
  }
  const cutoff = intelConfig.relevance.feed_cutoff;

  const cacheKey = `videos:${channel ?? ''}:${category ?? ''}:${liveRaw ?? ''}:${limit}:${query.cursor ?? ''}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }

  // Política editorial: vídeo com retirada ativa some das áreas
  // públicas — mesmo filtro incondicional dos artigos.
  const where: string[] = ['COALESCE(vs.relevance_score, 0) >= $1', VIDEO_NOT_TAKEN_DOWN_SQL];
  const params: unknown[] = [cutoff];
  if (channel) {
    params.push(channel);
    where.push(`v.channel_slug = $${params.length}`);
  }
  if (category) {
    params.push(category);
    where.push(`vs.primary_category = $${params.length}`);
  }
  if (live !== null) {
    params.push(live);
    where.push(`v.is_live = $${params.length}`);
  }
  if (cursor) {
    params.push(cursor.publishedAt, cursor.id);
    where.push(
      `(v.published_at, v.id) < ($${params.length - 1}, $${params.length})`,
    );
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const orderSql = 'ORDER BY v.published_at DESC NULLS LAST, v.id DESC';
  params.push(limit + 1);
  const { rows } = await pool.query<VideoRow>(
    `${VIDEO_SELECT} ${whereSql} ${orderSql} LIMIT $${params.length}`,
    params,
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const body = {
    videos: page.map(toPublicVideo),
    next_cursor: hasMore && last ? encodeCursor(last.published_at, last.id) : null,
  };
  await cache.set(cacheKey, JSON.stringify(body), 60);
  reply.header('X-Cache', 'MISS');
  return body;
}

app.get('/videos', listVideos);
app.get('/api/videos', listVideos);

const YOUTUBE_VIDEO_ID_RE = /^[0-9A-Za-z_-]{11}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getVideo(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  let rows: VideoRow[];
  if (YOUTUBE_VIDEO_ID_RE.test(id)) {
    ({ rows } = await pool.query<VideoRow>(
      `${VIDEO_SELECT} WHERE v.video_id = $1 AND ${VIDEO_NOT_TAKEN_DOWN_SQL}`,
      [id],
    ));
  } else if (UUID_RE.test(id)) {
    ({ rows } = await pool.query<VideoRow>(
      `${VIDEO_SELECT} WHERE v.id = $1 AND ${VIDEO_NOT_TAKEN_DOWN_SQL}`,
      [id],
    ));
  } else {
    return reply.code(404).send({ error: 'video nao encontrado' });
  }
  if (!rows[0]) return reply.code(404).send({ error: 'video nao encontrado' });
  return toPublicVideo(rows[0]);
}

app.get('/videos/:id', getVideo);
app.get('/api/videos/:id', getVideo);

// ---------------------------------------------------------------------------
// Política Editorial — admin de retiradas (docs/POLITICA-EDITORIAL.md).
//
// POST /admin/takedowns: registra um pedido de retirada. O conteúdo
// some IMEDIATAMENTE de todas as áreas públicas (o registro invalida
// o cache das listas) e não é reimportado enquanto a retirada estiver
// ativa. GET /admin/takedowns: lista a auditoria. POST
// /admin/takedowns/:id/revoke: revoga (nova autorização/fundamento) —
// o registro continua existindo como auditoria.
//
// Autenticação: o MESMO INGEST_TOKEN do POST /ingest (503 sem ele
// configurado, 401 com ele errado). Não há interface web: o registro
// é feito por quem recebe o pedido de retirada (operador), com o
// token. O canal de contato do pedido (e-mail/formulário) ainda não
// existe — é pendência do Marlon; ver docs/POLITICA-EDITORIAL.md.
// ---------------------------------------------------------------------------

function requireAdminToken(request: FastifyRequest, reply: FastifyReply): boolean {
  const configured = process.env.INGEST_TOKEN;
  if (!configured) {
    void reply.code(503).send({ error: 'admin nao configurado (INGEST_TOKEN ausente)' });
    return false;
  }
  const provided = extractIngestToken(request);
  if (!provided || !tokensEqual(provided, configured)) {
    void reply.code(401).send({ error: 'token de admin invalido' });
    return false;
  }
  return true;
}

async function invalidatePublicCaches(): Promise<void> {
  // A retirada tem que refletir na hora: sem isso, as listas
  // continuariam servindo o conteúdo do cache por até 60s.
  // O /feed tem cache próprio (P0-B1, chave 'feed:...') e precisa
  // entrar aqui, senão o card retirado seguiria no feed até o TTL.
  await cache.deletePrefix('feed:');
  await cache.deletePrefix('articles:');
  await cache.deletePrefix('videos:');
}

app.post('/admin/takedowns', async (request, reply) => {
  if (!requireAdminToken(request, reply)) return;
  const body = (request.body ?? {}) as Record<string, unknown>;
  const contentKind = body.content_kind;
  if (contentKind !== 'article' && contentKind !== 'video') {
    return reply.code(400).send({ error: 'content_kind deve ser article ou video' });
  }
  const contentRef = resolveContentRef(contentKind, {
    content_ref: typeof body.content_ref === 'string' ? body.content_ref : undefined,
    url: typeof body.url === 'string' ? body.url : undefined,
  });
  if (!contentRef) {
    return reply.code(400).send({
      error:
        contentKind === 'article'
          ? 'informe url (original) ou content_ref (url_hash)'
          : 'informe url (watch/shorts) ou content_ref (video_id)',
    });
  }
  const requestedBy = typeof body.requested_by === 'string' ? body.requested_by.trim() : '';
  if (!requestedBy) {
    return reply.code(400).send({ error: 'requested_by obrigatorio (quem pediu a retirada)' });
  }
  try {
    const { record, created } = await registerTakedown(pool, {
      content_kind: contentKind,
      content_ref: contentRef,
      source_slug: typeof body.source_slug === 'string' ? body.source_slug : null,
      requested_by: requestedBy,
      reason: typeof body.reason === 'string' ? body.reason : null,
      notes: typeof body.notes === 'string' ? body.notes : null,
    });
    await invalidatePublicCaches();
    app.log.info({ msg: 'takedown_registered', id: record.id, content_kind: contentKind, content_ref: contentRef, created });
    return reply.code(created ? 201 : 200).send({ takedown: record, created });
  } catch (err) {
    request.log.error({ err, msg: 'takedown_register_error' });
    return reply.code(500).send({ error: 'falha ao registrar retirada' });
  }
});

app.get('/admin/takedowns', async (request, reply) => {
  if (!requireAdminToken(request, reply)) return;
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100', 10) || 100, 1), 500);
  try {
    const takedowns = await listTakedowns(pool, limit);
    return { takedowns };
  } catch (err) {
    request.log.error({ err, msg: 'takedown_list_error' });
    return reply.code(500).send({ error: 'falha ao listar retiradas' });
  }
});

app.post('/admin/takedowns/:id/revoke', async (request, reply) => {
  if (!requireAdminToken(request, reply)) return;
  const { id } = request.params as { id: string };
  if (!UUID_RE.test(id)) {
    return reply.code(400).send({ error: 'id invalido' });
  }
  try {
    const record = await revokeTakedown(pool, id);
    if (!record) return reply.code(404).send({ error: 'retirada nao encontrada' });
    await invalidatePublicCaches();
    app.log.info({ msg: 'takedown_revoked', id: record.id, content_kind: record.content_kind, content_ref: record.content_ref });
    return { takedown: record };
  } catch (err) {
    request.log.error({ err, msg: 'takedown_revoke_error' });
    return reply.code(500).send({ error: 'falha ao revogar retirada' });
  }
});

// ---------------------------------------------------------------------------
// Radar do Mercado da Bola (migration 018, src/mercado.ts).
//
// Autorização de Marlon (2026-12-11): curadoria MANUAL aprovada por
// ele — nada de extração automática publicando status de negociação.
// O front (aba nova no lugar do Favoritos) vem em etapa seguinte,
// depois que esta PR mergear; o contrato é este:
//
//   GET  /mercado (público, alias /api/mercado)
//        -> { chegando: [...], saindo: [...] } só movimentações
//           ativas, fechadas (contratado/vendido) primeiro, depois
//           destaque manual e atualização mais recente. Cada item:
//           { id, player_name, position, current_club, direction,
//             status, note, article_id, article_url, photo_url,
//             sort_order, featured, active, created_at, updated_at }.
//           Sem cache: a lista é pequena e a curadoria tem que
//           refletir na hora.
//   POST /admin/mercado            (token) cria -> 201 { movimentacao }
//   GET  /admin/mercado            (token) lista todas, incl. inativas
//   POST /admin/mercado/:id        (token) edição parcial
//   POST /admin/mercado/:id/desativar (token) some da leitura pública
//   POST /admin/mercado/:id/ativar    (token) volta à leitura pública
//        (aliases /api/admin/mercado/... nas de escrita/leitura admin)
//
// Status por direção: chegando = sondado|negociando|encaminhado|
// contratado; saindo = sondado|negociando|encaminhado|vendido.
// Combinação inválida -> 400 e nada grava. Sem foto hospedada:
// photo_url é só URL externa oficial (https); sem foto, o front usa
// avatar de iniciais. Seed vazio: a primeira lista real entra pela
// curadoria, aprovada pelo Marlon — nenhum jogador inventado.
//
// Autenticação da curadoria: o MESMO INGEST_TOKEN dos takedowns
// (503 sem ele configurado, 401 com ele errado). Não há interface
// web: Marlon aprova a lista e as mudanças no chat e a atualização é
// aplicada por este caminho — sem PR a cada contratação.
// ---------------------------------------------------------------------------

async function handleMercadoPublic(request: FastifyRequest, reply: FastifyReply) {
  try {
    return await listPublicMercado(pool);
  } catch (err) {
    request.log.error({ err, msg: 'mercado_list_error' });
    return reply.code(500).send({ error: 'falha ao listar o radar do mercado' });
  }
}

app.get('/mercado', handleMercadoPublic);
app.get('/api/mercado', handleMercadoPublic);

function mercadoWriteError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  msg: string,
) {
  // article_id apontando para matéria inexistente: erro do pedido,
  // não do servidor.
  if ((err as { code?: string })?.code === '23503') {
    return reply.code(400).send({ error: 'article_id nao encontrado' });
  }
  request.log.error({ err, msg });
  return reply.code(500).send({ error: 'falha ao gravar movimentacao do radar' });
}

async function handleMercadoCreate(request: FastifyRequest, reply: FastifyReply) {
  if (!requireAdminToken(request, reply)) return;
  const parsed = validateMercadoInput(request.body, { partial: false });
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  try {
    const movimentacao = await createMovimentacao(pool, parsed.value);
    app.log.info({
      msg: 'mercado_created',
      id: movimentacao.id,
      direction: movimentacao.direction,
      status: movimentacao.status,
    });
    return reply.code(201).send({ movimentacao });
  } catch (err) {
    return mercadoWriteError(request, reply, err, 'mercado_create_error');
  }
}

async function handleMercadoAdminList(request: FastifyRequest, reply: FastifyReply) {
  if (!requireAdminToken(request, reply)) return;
  try {
    return { movimentacoes: await listAdminMercado(pool) };
  } catch (err) {
    request.log.error({ err, msg: 'mercado_admin_list_error' });
    return reply.code(500).send({ error: 'falha ao listar o radar do mercado' });
  }
}

async function handleMercadoUpdate(request: FastifyRequest, reply: FastifyReply) {
  if (!requireAdminToken(request, reply)) return;
  const { id } = request.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'id invalido' });
  const parsed = validateMercadoInput(request.body, { partial: true });
  if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
  try {
    const result = await updateMovimentacao(pool, id, parsed.value);
    if (!result.ok) {
      return reply.code(result.notFound ? 404 : 400).send({ error: result.error });
    }
    app.log.info({
      msg: 'mercado_updated',
      id: result.movimentacao.id,
      direction: result.movimentacao.direction,
      status: result.movimentacao.status,
      active: result.movimentacao.active,
    });
    return { movimentacao: result.movimentacao };
  } catch (err) {
    return mercadoWriteError(request, reply, err, 'mercado_update_error');
  }
}

function handleMercadoSetActive(active: boolean) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireAdminToken(request, reply)) return;
    const { id } = request.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'id invalido' });
    try {
      const movimentacao = await setMovimentacaoActive(pool, id, active);
      if (!movimentacao) {
        return reply.code(404).send({ error: 'movimentacao nao encontrada' });
      }
      app.log.info({ msg: active ? 'mercado_activated' : 'mercado_deactivated', id });
      return { movimentacao };
    } catch (err) {
      return mercadoWriteError(request, reply, err, 'mercado_set_active_error');
    }
  };
}

app.post('/admin/mercado', handleMercadoCreate);
app.post('/api/admin/mercado', handleMercadoCreate);
app.get('/admin/mercado', handleMercadoAdminList);
app.get('/api/admin/mercado', handleMercadoAdminList);
app.post('/admin/mercado/:id', handleMercadoUpdate);
app.post('/api/admin/mercado/:id', handleMercadoUpdate);
app.post('/admin/mercado/:id/desativar', handleMercadoSetActive(false));
app.post('/api/admin/mercado/:id/desativar', handleMercadoSetActive(false));
app.post('/admin/mercado/:id/ativar', handleMercadoSetActive(true));
app.post('/api/admin/mercado/:id/ativar', handleMercadoSetActive(true));

// ---------------------------------------------------------------------------
// Bolão — etapa B1: cadastro (migration 012).
//
// Identidade via Supabase Auth (GoTrue): o backend NUNCA recebe nem
// armazena senha. O front usa o Supabase Auth JS diretamente
// (signUp / signIn / resetPasswordForEmail — confirmação e recuperação
// de senha por e-mail, gratuitas no plano Free); o backend só verifica
// o Bearer token em GET ${SUPABASE_URL}/auth/v1/user (ver
// src/bolao/auth.ts) e usa o `sub` como id em public.users.
//
//   POST /bolao/profile    (auth) cria/atualiza nome, telefone e
//                          confirmação 18+ (D6); upsert por id=sub.
//   GET  /bolao/me         (auth) perfil do próprio usuário.
//   GET  /bolao/me/history (auth) histórico de pontos (vazio até a
//                          B4 preencher bolao_points_history).
//   GET  /bolao/ranking    (público; exige edition_id) posição +
//                          nome de exibição + pontos, com desempate
//                          total → exatos → vencedores
//                          → nome; NUNCA e-mail/telefone.
//
// Sem SUPABASE_URL/SUPABASE_ANON_KEY: 503 (mesmo padrão do
// INGEST_TOKEN ausente). Sem token ou token inválido: 401.
// Isolamento no caminho Fastify: TODA query filtra user_id = sub — o
// RLS da migration 012 é defesa em profundidade + proteção do
// caminho PostgREST (o pool conecta como postgres e bypassa o RLS).
// ---------------------------------------------------------------------------

interface BolaoProfileRow {
  id: string;
  email: string | null;
  name: string | null;
  phone: string | null;
  age_confirmed: boolean;
  age_confirmed_at: string | null;
  created_at: string;
}

function toPublicProfile(row: BolaoProfileRow) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    phone: row.phone,
    age_confirmed: row.age_confirmed,
    age_confirmed_at: row.age_confirmed_at,
    created_at: row.created_at,
  };
}

async function requireBolaoAuth(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<SupabaseUser | null> {
  if (!supabaseAuthConfigured()) {
    void reply.code(503).send({
      error: 'autenticacao nao configurada (SUPABASE_URL/SUPABASE_ANON_KEY ausentes)',
    });
    return null;
  }
  const auth = request.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    void reply.code(401).send({ error: 'token de autenticacao ausente' });
    return null;
  }
  let user: SupabaseUser | null;
  try {
    user = await verifySupabaseToken(auth.slice('Bearer '.length).trim());
  } catch (err) {
    if (err instanceof SupabaseAuthNotConfigured) {
      void reply.code(503).send({
        error: 'autenticacao nao configurada (SUPABASE_URL/SUPABASE_ANON_KEY ausentes)',
      });
      return null;
    }
    throw err;
  }
  if (!user) {
    void reply.code(401).send({ error: 'token de autenticacao invalido' });
    return null;
  }
  return user;
}

// Telefone formato básico BR: 10–11 dígitos (DDD + número) ou 12–13
// com DDI 55 na frente. Não valida DDD nem operadora — só o formato.
function isValidBrPhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 11) return true;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return true;
  return false;
}

async function handleBolaoProfile(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const body = (request.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 2) {
    return reply.code(400).send({ error: 'nome deve ter ao menos 2 caracteres' });
  }
  // Limite de 120 caracteres (correção da auditoria da PR #29): sem
  // teto, um nome gigante vira DoS de armazenamento e quebra layout.
  // O CHECK users_name_length_chk na migration 012 é defesa em
  // profundidade para escrita direta no banco.
  if (name.length > 120) {
    return reply.code(400).send({ error: 'nome deve ter no maximo 120 caracteres' });
  }
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  if (!isValidBrPhone(phone)) {
    return reply.code(400).send({ error: 'telefone invalido (formato BR esperado)' });
  }
  // D6: só maiores de 18 anos. A confirmação é uma declaração do
  // usuário no cadastro; sem ela, o perfil não é criado/atualizado.
  if (body.age_confirmed !== true) {
    return reply.code(400).send({ error: 'confirmacao de maioridade (18+) obrigatoria' });
  }
  try {
    // 409: o e-mail do JWT já pertence a OUTRO id em users — nunca
    // fazer link por e-mail (risco de sequestro de conta): o usuário
    // resolve no Supabase Auth (outro e-mail ou recuperação).
    if (user.email) {
      const { rows: clash } = await pool.query<{ id: string }>(
        'SELECT id FROM users WHERE email = $1 AND id <> $2',
        [user.email, user.id],
      );
      if (clash.length > 0) {
        return reply.code(409).send({ error: 'email ja cadastrado em outra conta' });
      }
    }
    const { rows } = await pool.query<BolaoProfileRow>(
      `INSERT INTO users (id, email, name, phone, age_confirmed, age_confirmed_at)
         VALUES ($1, $2, $3, $4, TRUE, now())
       ON CONFLICT (id) DO UPDATE SET
         -- Nunca sobrescrever o e-mail existente com NULL: o JWT
         -- pode vir sem e-mail (ex.: provedor sem e-mail verificado)
         -- e o upsert apagaria o e-mail já cadastrado. COALESCE
         -- preserva o e-mail existente quando o JWT não traz um.
         email = COALESCE(EXCLUDED.email, users.email),
         name = EXCLUDED.name,
         phone = EXCLUDED.phone,
         age_confirmed = TRUE,
         age_confirmed_at = now()
       RETURNING id, email, name, phone, age_confirmed, age_confirmed_at, created_at`,
      [user.id, user.email, name, phone],
    );
    return { profile: toPublicProfile(rows[0]) };
  } catch (err) {
    // Corrida (correção da auditoria da PR #29): o pré-cheque de
    // e-mail acima NÃO é atômico com o INSERT — dois POSTs
    // simultâneos com o mesmo e-mail passam no SELECT e um deles
    // bate no UNIQUE de users.email (PG 23505). A corrida responde
    // 409 (mesma mensagem do pré-cheque), nunca 500.
    const pgCode = (err as { code?: unknown } | null | undefined)?.code;
    if (pgCode === '23505') {
      return reply.code(409).send({ error: 'email ja cadastrado em outra conta' });
    }
    request.log.error({ err, msg: 'bolao_profile_error' });
    return reply.code(500).send({ error: 'falha ao salvar perfil' });
  }
}

app.post('/bolao/profile', handleBolaoProfile);
app.post('/api/bolao/profile', handleBolaoProfile);

async function handleBolaoMe(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const { rows } = await pool.query<BolaoProfileRow>(
    'SELECT id, email, name, phone, age_confirmed, age_confirmed_at, created_at FROM users WHERE id = $1',
    [user.id],
  );
  if (!rows[0]) return reply.code(404).send({ error: 'perfil nao encontrado' });
  return { profile: toPublicProfile(rows[0]) };
}

app.get('/bolao/me', handleBolaoMe);
app.get('/api/bolao/me', handleBolaoMe);

interface BolaoHistoryRow {
  id: string;
  points_total: number;
  points_score: number;
  points_winner: number;
  points_scorer: number;
  scored_at: string;
  match_id: string;
  edition_id: string;
  home_team: string;
  away_team: string;
  home_score: number | null;
  away_score: number | null;
  kickoff_at: string;
}

async function handleBolaoHistory(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const query = request.query as Record<string, string | undefined>;
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const { rows } = await pool.query<BolaoHistoryRow>(
    `SELECT h.id, h.points_total, h.points_score, h.points_winner, h.points_scorer,
            h.scored_at, h.match_id,
            m.edition_id, m.home_team, m.away_team, m.home_score, m.away_score, m.kickoff_at
       FROM bolao_points_history h
       JOIN bolao_matches m ON m.id = h.match_id
      WHERE h.user_id = $1
      ORDER BY h.scored_at DESC, h.id DESC
      LIMIT $2`,
    [user.id, limit],
  );
  return {
    history: rows.map((r) => ({
      id: r.id,
      points_total: r.points_total,
      points_score: r.points_score,
      points_winner: r.points_winner,
      points_scorer: r.points_scorer,
      scored_at: r.scored_at,
      match: {
        id: r.match_id,
        edition_id: r.edition_id,
        home_team: r.home_team,
        away_team: r.away_team,
        home_score: r.home_score,
        away_score: r.away_score,
        kickoff_at: r.kickoff_at,
      },
    })),
  };
}

app.get('/bolao/me/history', handleBolaoHistory);
app.get('/api/bolao/me/history', handleBolaoHistory);

// Ranking público por edição: agrega bolao_scoring via
// predictions → usuário e matches → edição. Entram TODOS os
// usuários com ao menos um palpite na edição (B5, achado nº 3):
// quem só tem palpite tardio (fora da apuração) aparece com 0
// pontos, em vez de sumir do ranking. Desempate (D3, sem o
// critério de artilheiro — retirado por decisão de Marlon,
// 2026-12-09 ~21:41 -03): total DESC, exatos DESC, vencedores DESC.
// O NOME NÃO DESEMPATA: usuários totalmente empatados (mesmo total,
// mesmos exatos, mesmos acertos de vencedor) têm a MESMA posição
// (ex aequo), calculada por RANK() sobre os três critérios —
// nenhuma ordem fabricada. O empate persistente é decidido por
// SORTEIO PÚBLICO conforme o regulamento (decisão de Marlon,
// 2026-12-09 ~22:00 -03); o procedimento do sorteio fica para o
// lançamento — ver docs/REGULAMENTO.md e docs/DECISOES.md (B5).
// A ordem de exibição entre empatados é só um estabilizador
// determinístico (user_id ASC) e não decide posição. O nome de
// exibição é o nome do cadastro; quem ainda não completou o perfil
// aparece como "Torcedor vascaíno". NUNCA e-mail ou telefone na
// resposta. Cache de 60 s, como as demais listas públicas (o
// ranking só muda quando a B4 apura).
//
// Achado nº 2 (B5): pontos de jogo que DEIXOU de ser 'finished'
// NÃO entram no ranking — o filtro de status vive no LEFT JOIN
// do scoring (não no WHERE), para o usuário continuar aparecendo
// com 0 em vez de sumir. Só é alcançável por manipulação direta
// no banco (o sync nunca reverte 'finished'); o filtro é
// reversível — se o jogo voltar a 'finished', os pontos voltam
// sozinhos, sem re-apurar. O histórico (GET /bolao/me/history)
// NÃO filtra: é trilha de auditoria dos lançamentos (inclui os
// ajustes de correção).
async function handleBolaoRanking(request: FastifyRequest, reply: FastifyReply) {
  const query = request.query as Record<string, string | undefined>;
  const editionId = query.edition_id;
  if (!editionId || !UUID_RE.test(editionId)) {
    return reply.code(400).send({ error: 'edition_id obrigatorio (UUID valido)' });
  }
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '20', 10) || 20, 1), 100);
  const cacheKey = `bolao:ranking:${editionId}:${limit}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    reply.header('X-Cache', 'HIT');
    return JSON.parse(cached) as unknown;
  }
  // Leitura pura: deadlock transitório (ex.: DDL/escrita concorrente
  // fechando ciclo de locks de tabela) repete a consulta em vez de
  // virar 500 — observado uma vez sob carga no bolao-b5 (auditoria
  // da PR #60). Tentativas curtas: é caminho de leitura público.
  const { rows } = await withDeadlockRetry(
    () =>
      pool.query<{
        user_id: string;
        display_name: string;
        points_total: number;
        points_score: number;
        points_winner: number;
        scored_predictions: number;
        position: number;
      }>(
    // RANK() sobre os três critérios de desempate: empate total
    // repete a posição (ex aequo). O ORDER BY final só estabiliza a
    // exibição (user_id ASC) — não decide posição nem desempata.
    // A base é bolao_predictions (todos os participantes da edição)
    // com LEFT JOIN em bolao_scoring: quem não tem linha de
    // apuração (só palpite tardio) aparece com 0 (achado nº 3, B5).
    // O filtro de jogo 'finished' com placar vive NO JOIN do
    // scoring (achado nº 2, B5): ponto de jogo que deixou de ser
    // finalizado não soma — e o usuário continua aparecendo com 0.
    `SELECT user_id, display_name, points_total, points_score,
            points_winner, scored_predictions,
            RANK() OVER (ORDER BY points_total DESC, points_score DESC,
                                  points_winner DESC)::int AS position
       FROM (
         SELECT u.id AS user_id,
                COALESCE(NULLIF(TRIM(u.name), ''), 'Torcedor vascaíno') AS display_name,
                COALESCE(SUM(s.points_total), 0)::int AS points_total,
                COALESCE(SUM(s.points_score), 0)::int AS points_score,
                COALESCE(SUM(s.points_winner), 0)::int AS points_winner,
                COUNT(s.id)::int AS scored_predictions
           FROM bolao_predictions p
           JOIN bolao_matches m ON m.id = p.match_id
           JOIN users u ON u.id = p.user_id
           LEFT JOIN bolao_scoring s ON s.prediction_id = p.id
            AND m.status = 'finished'
            AND m.home_score IS NOT NULL
            AND m.away_score IS NOT NULL
          WHERE m.edition_id = $1
          GROUP BY u.id, u.name
       ) AS agg
      ORDER BY points_total DESC, points_score DESC,
               points_winner DESC, user_id ASC
      LIMIT $2`,
        [editionId, limit],
      ),
    { attempts: 5, baseDelayMs: 25, maxDelayMs: 500 },
  );
  const body = {
    edition_id: editionId,
    ranking: rows.map((r) => ({
      position: r.position,
      display_name: r.display_name,
      points_total: r.points_total,
      points_score: r.points_score,
      points_winner: r.points_winner,
      scored_predictions: r.scored_predictions,
    })),
  };
  await cache.set(cacheKey, JSON.stringify(body), CACHE_TTL_SECONDS);
  reply.header('X-Cache', 'MISS');
  return body;
}

app.get('/bolao/ranking', handleBolaoRanking);
app.get('/api/bolao/ranking', handleBolaoRanking);

// ---------------------------------------------------------------------------
// Bolão — etapa B2.1: jogos e resultados via FERJ (migration 014).
//
// A D2 foi SUPERADA: o plano gratuito da API-Football não cobre a
// temporada 2027 do Carioca (erro da API na 1ª rodada manual do
// workflow: "Free plans do not have access to this season, try from
// 2022 to 2024" — 0 jogos). A fonte do Carioca 2027 é a FERJ
// (Central de Jogos, https://www.fferj.com.br/partidas) — ver
// src/bolao/ferj.ts, src/bolao/sync-ferj.ts e docs/DECISOES.md (B2.1).
// O cliente API-Football continua no código, sem uso pelo sync.
//
// Sincronização programada DIÁRIA (não ao vivo, sem polling — a FERJ
// é lida 1x/dia: a visão do mês corrente; +1 para o mês anterior nos
// 3 primeiros dias do mês; ver src/bolao/sync-ferj.ts).
//
//   POST /bolao/admin/sync        (token) dispara a rodada (202 +
//                                 roda em segundo plano, como o POST
//                                 /ingest); acompanhe em .../status.
//   GET  /bolao/admin/sync/status (token) último resumo da rodada +
//                                 estado derivado do banco (contagens
//                                 por status, último resultado
//                                 sincronizado) + uso da FERJ no dia
//                                 (e o uso da API-Football, que fica
//                                 em 0 — o sync não a chama mais).
//
// Autenticação: o MESMO INGEST_TOKEN do POST /ingest (503 sem ele
// configurado; 401 sem token ou com token errado — aceito em
// `Authorization: Bearer <token>` ou `X-Ingest-Token`). NUNCA expor
// sincronização sem autenticação: ela escreve no banco. A FERJ não
// precisa de chave — sem chave para configurar, a rodada não tem o
// erro "não configurada" da B2; se a FERJ bloquear ou o layout mudar,
// a rodada termina com erro explícito em last_run.error, sem escrever
// dado parcial como se fosse completo.
//
// Trava contra execução dupla: reserva em memória NESTE processo
// (409 se já houver rodada em curso). Entre processos/instâncias a
// rodada é segura porque todos os writes são upserts por
// (edition_id, ferj_key) — duas rodadas simultâneas convergem para
// o mesmo estado.
//
// Em produção (Render Free, sem worker): um agendador externo chama
// POST /bolao/admin/sync 1x/dia (de manhã, após a rodada anterior —
// ex.: 09:00 BRT), no mesmo padrão do POST /ingest — ver
// docs/DEPLOY.md. O arquivo .github/workflows/bolao-sync.yml está na
// main (PR #31, mergeada 2026-12-09): cron diário 12:00 UTC = 09:00
// BRT, secret `INGEST_TOKEN`. O workflow NÃO mudou com a B2.1 — o
// contrato do endpoint (202/409, formato do status) é o mesmo.
// ---------------------------------------------------------------------------

// Rodada em curso NESTE processo (atalho rápido; a segurança entre
// processos vem dos upserts idempotentes — ver src/bolao/sync.ts).
// lastBolaoSync guarda o resumo da última rodada terminada, para
// GET /bolao/admin/sync/status.
let currentBolaoSync: { runId: string; startedAt: string } | null = null;
let lastBolaoSync: BolaoSyncSummary | null = null;

function requireBolaoSyncToken(
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const configured = process.env.INGEST_TOKEN;
  if (!configured) {
    void reply.code(503).send({ error: 'sincronizacao nao configurada (INGEST_TOKEN ausente)' });
    return false;
  }
  const provided = extractIngestToken(request);
  if (!provided || !tokensEqual(provided, configured)) {
    void reply.code(401).send({ error: 'token de sincronizacao invalido' });
    return false;
  }
  return true;
}

async function runBolaoSyncInBackground(
  runId: string,
  startedAt: string,
  editionId: string | undefined,
  force: boolean,
): Promise<void> {
  try {
    // B2.1: a rodada é via FERJ (sem chave — não há o erro "não
    // configurada" da B2; o sync devolve o resumo com ok=false e o
    // erro explícito quando a FERJ bloqueia ou o layout muda).
    lastBolaoSync = await syncBolaoFerj(pool, { editionId, force });
  } catch (err) {
    // Rede de segurança: o sync FERJ já trata os erros esperados e
    // devolve resumo; só um erro inesperado chega aqui — registra no
    // status em vez de deixar last_run nulo (o operador vê o que
    // aconteceu sem precisar ler log).
    const message = err instanceof Error ? err.message : String(err);
    app.log.error({ err, msg: 'bolao_sync_error', run_id: runId });
    lastBolaoSync = {
      ok: false,
      source: 'ferj',
      edition_id: editionId ?? '',
      edition_name: '',
      season: '',
      league_id: null,
      league_name: null,
      fixtures_fetched: 0,
      matches_upserted: 0,
      results_recorded: 0,
      requests_used: 0,
      requests_remaining: null,
      budget_exhausted: false,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      error: message,
    };
  } finally {
    if (currentBolaoSync?.runId === runId) currentBolaoSync = null;
  }
}

async function handleBolaoSync(request: FastifyRequest, reply: FastifyReply) {
  if (!requireBolaoSyncToken(request, reply)) return;
  if (currentBolaoSync) {
    return reply.code(409).send({
      error: 'sincronizacao do bolao em andamento',
      run_id: currentBolaoSync.runId,
      started_at: currentBolaoSync.startedAt,
    });
  }
  const body = (request.body ?? {}) as Record<string, unknown>;
  const editionId =
    typeof body.edition_id === 'string' && body.edition_id ? body.edition_id : undefined;
  if (editionId && !UUID_RE.test(editionId)) {
    return reply.code(400).send({ error: 'edition_id deve ser um UUID valido' });
  }
  const force = body.force === true;
  // Reserva SÍNCRONA antes de qualquer await (mesmo padrão do POST
  // /ingest): duas chamadas simultâneas não passam juntas pela
  // checagem de currentBolaoSync acima.
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  currentBolaoSync = { runId, startedAt };
  void runBolaoSyncInBackground(runId, startedAt, editionId, force);
  return reply.code(202).send({
    ok: true,
    status: 'accepted',
    run_id: runId,
    started_at: startedAt,
    message: 'sincronizacao do bolao aceita; acompanhe em GET /bolao/admin/sync/status',
  });
}

app.post('/bolao/admin/sync', handleBolaoSync);
app.post('/api/bolao/admin/sync', handleBolaoSync);

async function handleBolaoSyncStatus(request: FastifyRequest, reply: FastifyReply) {
  if (!requireBolaoSyncToken(request, reply)) return;
  const query = request.query as Record<string, string | undefined>;
  const editionId = query.edition_id;
  if (editionId && !UUID_RE.test(editionId)) {
    return reply.code(400).send({ error: 'edition_id deve ser um UUID valido' });
  }
  // Snapshot do estado em memória ANTES da consulta ao banco: se a
  // rodada terminar entre a consulta e a montagem da resposta, o
  // status devolveria running=null + last_run concluído com a
  // contagem do MEIO da rodada (sync_status defasado). Lendo a
  // memória primeiro, "terminou" (running null + last_run) implica
  // contagem posterior ao fim da rodada; no pior caso a resposta
  // mostra running com a contagem já completa, e o próximo poll
  // assenta. (Corrida real, exposta pelo teste (o) do bolao-b2 na
  // suíte completa em paralelo, 2026-12-11.)
  const running = currentBolaoSync
    ? { run_id: currentBolaoSync.runId, started_at: currentBolaoSync.startedAt }
    : null;
  const lastRun = lastBolaoSync;
  const syncStatus = await getBolaoSyncStatus(pool, { editionId });
  return {
    running,
    last_run: lastRun,
    sync_status: syncStatus,
    // Uso da FERJ no dia (a fonte atual, B2.1). O uso da API-Football
    // continua sendo devolvido (fica em 0 — o sync não a chama mais).
    ferj_usage_today: getFerjUsage(),
    api_usage_today: getApiFootballUsage(),
  };
}

app.get('/bolao/admin/sync/status', handleBolaoSyncStatus);
app.get('/api/bolao/admin/sync/status', handleBolaoSyncStatus);

// ---------------------------------------------------------------------------
// Bolão — etapa B5: abertura e fechamento de edições (operação).
//
//   POST /bolao/admin/editions/:id/open  (token) draft → open.
//   POST /bolao/admin/editions/:id/close (token) open → closed.
//
// Autenticação: o MESMO INGEST_TOKEN do POST /ingest (503 sem ele
// configurado; 401 sem token ou com token errado). São ações de
// operador — nunca públicas: abrir/fechar muda o que vale ponto e
// o que aceita palpite. Códigos: 400 id malformado, 404 edição
// inexistente, 409 transição inválida (já no estado pedido, fechar
// 'draft', reabrir 'closed', ou outra edição já 'open'). Ver
// src/bolao/editions.ts e docs/DECISOES.md (B5).
// ---------------------------------------------------------------------------

async function handleBolaoEditionOpen(request: FastifyRequest, reply: FastifyReply) {
  if (!requireBolaoSyncToken(request, reply)) return;
  const { id } = request.params as { id?: string };
  if (!id || !UUID_RE.test(id)) {
    return reply.code(400).send({ error: 'edition_id obrigatorio (UUID valido)' });
  }
  const result = await openBolaoEdition(pool, id);
  if (!result.ok) {
    if (result.error === 'edicao nao encontrada') {
      return reply.code(404).send({ error: result.error });
    }
    return reply.code(409).send({ error: result.error });
  }
  return {
    edition: {
      id: result.edition_id,
      name: result.name,
      season: result.season,
      status: result.status,
      previous_status: result.previous_status,
    },
  };
}

app.post('/bolao/admin/editions/:id/open', handleBolaoEditionOpen);
app.post('/api/bolao/admin/editions/:id/open', handleBolaoEditionOpen);

async function handleBolaoEditionClose(request: FastifyRequest, reply: FastifyReply) {
  if (!requireBolaoSyncToken(request, reply)) return;
  const { id } = request.params as { id?: string };
  if (!id || !UUID_RE.test(id)) {
    return reply.code(400).send({ error: 'edition_id obrigatorio (UUID valido)' });
  }
  const result = await closeBolaoEdition(pool, id);
  if (!result.ok) {
    if (result.error === 'edicao nao encontrada') {
      return reply.code(404).send({ error: result.error });
    }
    return reply.code(409).send({ error: result.error });
  }
  return {
    edition: {
      id: result.edition_id,
      name: result.name,
      season: result.season,
      status: result.status,
      previous_status: result.previous_status,
    },
  };
}

app.post('/bolao/admin/editions/:id/close', handleBolaoEditionClose);
app.post('/api/bolao/admin/editions/:id/close', handleBolaoEditionClose);

// ---------------------------------------------------------------------------
// Bolão — etapa B3 (back): palpites (SEM migration nova — o schema
// da B0 já cobre: bolao_predictions com unique(user_id, match_id),
// home_score/away_score, locked_at e updated_at; kickoff_at
// anulável desde a migration 014).
//
//   POST /bolao/predictions (auth) cria OU ALTERA o palpite do
//                            usuário no jogo (upsert pelo
//                            unique(user_id, match_id) — um palpite
//                            por usuário por jogo, desde a B0).
//   GET  /bolao/predictions (auth) lista SÓ os palpites do próprio
//                            usuário, com filtro opcional por
//                            match_id e/ou edition_id.
//
// Palpite = SÓ o placar (home_score x away_score, inteiros >= 0).
// Sem autor do gol: não há bônus de artilheiro (retirado por
// decisão de Marlon, 2026-12-09 ~21:41 -03) — o corpo NÃO aceita
// scorer_player_id (400 se vier não-nulo) e nada de artilheiro é
// lido nem gravado.
//
// Trava no apito inicial (D3): depois do kickoff não se cria nem
// se altera palpite — 409. Travado também quando o jogo está
// finalizado/cancelado ou já tem resultado registrado, e quando a
// edição está 'closed' (B5). A trava é verificada na hora da
// escrita, DENTRO de uma transação curta com FOR UPDATE na linha
// do jogo (B5, achado nº 4 — antes a leitura era fora da transação
// e a trava podia ser furada pela apuração simultânea): locked_at
// continua NULL — a B4 o preencherá ao apurar (ver docs/DECISOES.md).
//
// DECISÃO (kickoff_at NULL): os 6 jogos da semente têm kickoff_at
// NULL (a FERJ só publica a hora na tabela detalhada de janeiro de
// 2027 — ver B2.1). Enquanto a hora for NULL, a trava por horário
// NÃO pode ser aplicada e o palpite fica aberto — não se inventa
// hora nem se trava pela data da rodada. Quando o sync FERJ
// preencher kickoff_at, a trava passa a valer. Ver docs/DECISOES.md
// (B3).
//
// Pré-requisito: o usuário precisa ter o perfil completo
// (POST /bolao/profile — D1/D6). Sem linha em users, o palpite
// responde 409 pedindo o cadastro — nunca se cria usuário implícito
// pelo palpite (o cadastro com nome/telefone/18+ é o único caminho).
//
// Códigos: 401 sem token/inválido, 503 sem SUPABASE_URL/ANON_KEY
// (via requireBolaoAuth, mesmo padrão da B1); 400 placar inválido,
// match_id malformado, scorer no corpo ou filtro malformado; 404
// jogo inexistente; 409 jogo travado ou perfil incompleto.
// ---------------------------------------------------------------------------

interface BolaoPredictionMatchRow {
  id: string;
  edition_id: string;
  round: number;
  home_team: string;
  away_team: string;
  kickoff_at: string | Date | null;
  kickoff_date: string | Date | null;
  venue: string | null;
  status: string;
  home_score: number | null;
  away_score: number | null;
}

interface BolaoPredictionRow {
  id: string;
  user_id: string;
  match_id: string;
  home_score: number;
  away_score: number;
  locked_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

interface BolaoPredictionPublic {
  id: string;
  user_id: string;
  match_id: string;
  home_score: number;
  away_score: number;
  locked_at: string | null;
  created_at: string;
  updated_at: string;
  match: {
    id: string;
    edition_id: string;
    round: number;
    home_team: string;
    away_team: string;
    kickoff_at: string | null;
    kickoff_date: string | null;
    venue: string | null;
    status: string;
    home_score: number | null;
    away_score: number | null;
  };
}

// O pg devolve TIMESTAMPTZ/DATE como Date; a resposta pública usa
// string ISO (kickoff_date só a data, AAAA-MM-DD).
function toIso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toDateOnly(value: string | Date | null): string | null {
  if (value === null) return null;
  return (value instanceof Date ? value.toISOString() : value).slice(0, 10);
}

function toPublicPrediction(
  row: BolaoPredictionRow,
  match: BolaoPredictionMatchRow,
): BolaoPredictionPublic {
  return {
    id: row.id,
    user_id: row.user_id,
    match_id: row.match_id,
    home_score: row.home_score,
    away_score: row.away_score,
    locked_at: toIso(row.locked_at),
    created_at: toIso(row.created_at) ?? '',
    updated_at: toIso(row.updated_at) ?? '',
    match: {
      id: match.id,
      edition_id: match.edition_id,
      round: match.round,
      home_team: match.home_team,
      away_team: match.away_team,
      kickoff_at: toIso(match.kickoff_at),
      kickoff_date: toDateOnly(match.kickoff_date),
      venue: match.venue,
      status: match.status,
      home_score: match.home_score,
      away_score: match.away_score,
    },
  };
}

// Placar válido: número JSON inteiro >= 0 nos dois lados. String
// ("2"), decimal (2.5), negativo ou ausente → 400. Sem teto
// inventado: o CHECK do schema só exige >= 0.
function isValidBolaoScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

// Trava no apito: devolve o motivo do bloqueio ou null quando o
// palpite ainda pode ser criado/alterado. Ordem: resultado/status
// primeiro (não dependem do relógio), depois o horário. kickoff_at
// NULL = sem hora conhecida = aberto (decisão B3 documentada acima).
function bolaoPredictionLockReason(
  match: BolaoPredictionMatchRow,
  now: Date,
): string | null {
  if (match.status === 'finished' || match.status === 'cancelled') {
    return 'jogo finalizado ou cancelado';
  }
  if (match.home_score !== null || match.away_score !== null) {
    return 'jogo com resultado registrado';
  }
  if (match.kickoff_at !== null && new Date(match.kickoff_at).getTime() <= now.getTime()) {
    return 'apito inicial ja passou';
  }
  return null;
}

async function handleBolaoCreatePrediction(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const body = (request.body ?? {}) as Record<string, unknown>;
  const matchId = typeof body.match_id === 'string' ? body.match_id : '';
  if (!matchId || !UUID_RE.test(matchId)) {
    return reply.code(400).send({ error: 'match_id obrigatorio (UUID valido)' });
  }
  if (!isValidBolaoScore(body.home_score) || !isValidBolaoScore(body.away_score)) {
    return reply.code(400).send({ error: 'placar invalido (inteiros >= 0 nos dois lados)' });
  }
  // Sem autor do gol (decisão de Marlon, 2026-12-09 ~21:41 -03):
  // palpite é só o placar. null explícito é aceito (ausência); um
  // valor qualquer é erro claro em vez de perda silenciosa de dado.
  if (body.scorer_player_id !== undefined && body.scorer_player_id !== null) {
    return reply.code(400).send({ error: 'palpite sem autor do gol (somente placar)' });
  }
  const homeScore = body.home_score;
  const awayScore = body.away_score;
  // Transação curta (B5, achado nº 4 — corrida B3↔B4): a leitura
  // do jogo, a trava no apito, o pré-requisito de perfil e o
  // upsert acontecem NA MESMA transação, com a linha do jogo
  // travada por FOR UPDATE. Antes, a leitura era fora da transação
  // e a trava podia ser furada: o jogo virava 'finished' (sync) ou
  // era apurado entre a leitura e o upsert, e o palpite entrava
  // com o placar antigo — ou era apurado com o valor antigo. A
  // apuração (src/bolao/score.ts) lê o jogo com o MESMO FOR UPDATE
  // dentro da transação dela: os dois caminhos se serializam por
  // jogo. A transação é curta (milissegundos) — não é a transação
  // longa descartada no comentário da trava de ingestão.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: matchRows } = await client.query<BolaoPredictionMatchRow>(
      `SELECT id, edition_id, round, home_team, away_team, kickoff_at, kickoff_date,
              venue, status, home_score, away_score
         FROM bolao_matches WHERE id = $1 FOR UPDATE`,
      [matchId],
    );
    const match = matchRows[0];
    if (!match) {
      await client.query('ROLLBACK');
      return reply.code(404).send({ error: 'jogo nao encontrado' });
    }
    const lockReason = bolaoPredictionLockReason(match, new Date());
    if (lockReason) {
      await client.query('ROLLBACK');
      return reply.code(409).send({ error: `palpite travado: ${lockReason}` });
    }
    // Edição 'closed' não aceita palpite novo (B5): o campeonato
    // encerrou e o pódio está definido. Edição 'draft' ACEITA —
    // os palpites são colhidos antes da abertura (ver
    // src/bolao/editions.ts).
    const { rows: editionRows } = await client.query<{ status: string }>(
      'SELECT status FROM bolao_editions WHERE id = $1',
      [match.edition_id],
    );
    if (editionRows[0]?.status === 'closed') {
      await client.query('ROLLBACK');
      return reply.code(409).send({ error: 'palpite travado: edicao encerrada' });
    }
    // Pré-requisito D1/D6: perfil completo. Sem linha em users, 409
    // pedindo o cadastro — nunca criar usuário implícito aqui.
    const { rows: profileRows } = await client.query<{ id: string }>(
      'SELECT id FROM users WHERE id = $1',
      [user.id],
    );
    if (profileRows.length === 0) {
      await client.query('ROLLBACK');
      return reply.code(409).send({
        error: 'complete o cadastro (nome, telefone e 18+) antes de palpitar',
      });
    }
    // Upsert: um palpite por usuário por jogo (unique(user_id,
    // match_id) da B0). (xmax = 0) distingue criado de alterado:
    // INSERT deixa xmax = 0; o DO UPDATE marca xmax com o xid da
    // transação corrente. A resposta diz qual dos dois aconteceu.
    const { rows } = await client.query<BolaoPredictionRow & { created: boolean }>(
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
         VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, match_id) DO UPDATE SET
         home_score = EXCLUDED.home_score,
         away_score = EXCLUDED.away_score,
         updated_at = now()
       RETURNING id, user_id, match_id, home_score, away_score, locked_at,
                 created_at, updated_at, (xmax = 0) AS created`,
      [user.id, match.id, homeScore, awayScore],
    );
    await client.query('COMMIT');
    const row = rows[0];
    return { prediction: toPublicPrediction(row, match), created: row.created };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const pgCode = (err as { code?: unknown } | null | undefined)?.code;
    // Corrida: o perfil foi apagado entre a checagem e o INSERT —
    // o FK user_id (23503) vira o mesmo 409 do pré-cheque.
    if (pgCode === '23503') {
      return reply.code(409).send({
        error: 'complete o cadastro (nome, telefone e 18+) antes de palpitar',
      });
    }
    request.log.error({ err, msg: 'bolao_prediction_error' });
    return reply.code(500).send({ error: 'falha ao salvar palpite' });
  } finally {
    client.release();
  }
}

app.post('/bolao/predictions', handleBolaoCreatePrediction);
app.post('/api/bolao/predictions', handleBolaoCreatePrediction);

async function handleBolaoListPredictions(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const query = request.query as Record<string, string | undefined>;
  const matchId = query.match_id;
  const editionId = query.edition_id;
  if (matchId && !UUID_RE.test(matchId)) {
    return reply.code(400).send({ error: 'match_id deve ser um UUID valido' });
  }
  if (editionId && !UUID_RE.test(editionId)) {
    return reply.code(400).send({ error: 'edition_id deve ser um UUID valido' });
  }
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100', 10) || 100, 1), 100);
  const conditions = ['p.user_id = $1'];
  const params: unknown[] = [user.id];
  if (matchId) {
    params.push(matchId);
    conditions.push(`p.match_id = $${params.length}`);
  }
  if (editionId) {
    params.push(editionId);
    conditions.push(`m.edition_id = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await pool.query<
    BolaoPredictionRow & {
      m_id: string;
      m_edition_id: string;
      m_round: number;
      m_home_team: string;
      m_away_team: string;
      m_kickoff_at: string | Date | null;
      m_kickoff_date: string | Date | null;
      m_venue: string | null;
      m_status: string;
      m_home_score: number | null;
      m_away_score: number | null;
    }
  >(
    `SELECT p.id, p.user_id, p.match_id, p.home_score, p.away_score, p.locked_at,
            p.created_at, p.updated_at,
            m.id AS m_id, m.edition_id AS m_edition_id, m.round AS m_round,
            m.home_team AS m_home_team, m.away_team AS m_away_team,
            m.kickoff_at AS m_kickoff_at, m.kickoff_date AS m_kickoff_date,
            m.venue AS m_venue, m.status AS m_status,
            m.home_score AS m_home_score, m.away_score AS m_away_score
       FROM bolao_predictions p
       JOIN bolao_matches m ON m.id = p.match_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY m.kickoff_at ASC NULLS LAST, m.kickoff_date ASC NULLS LAST, p.match_id ASC
      LIMIT $${params.length}`,
    params,
  );
  return {
    predictions: rows.map((r) =>
      toPublicPrediction(
        {
          id: r.id,
          user_id: r.user_id,
          match_id: r.match_id,
          home_score: r.home_score,
          away_score: r.away_score,
          locked_at: r.locked_at,
          created_at: r.created_at,
          updated_at: r.updated_at,
        },
        {
          id: r.m_id,
          edition_id: r.m_edition_id,
          round: r.m_round,
          home_team: r.m_home_team,
          away_team: r.m_away_team,
          kickoff_at: r.m_kickoff_at,
          kickoff_date: r.m_kickoff_date,
          venue: r.m_venue,
          status: r.m_status,
          home_score: r.m_home_score,
          away_score: r.m_away_score,
        },
      ),
    ),
  };
}

app.get('/bolao/predictions', handleBolaoListPredictions);
app.get('/api/bolao/predictions', handleBolaoListPredictions);

// ---------------------------------------------------------------------------
// Bolão — etapa B3 (back, parte 2): jogos + edições + alias de
// palpites (sem migration nova — o schema da B0 já cobre tudo; a
// edição vigente é DERIVADA do status, não é coluna).
//
//   GET /bolao/matches   (auth) jogos de uma edição, cada um com o
//                         palpite DO PRÓPRIO usuário (ou null).
//                         Sem edition_id, usa a edição vigente.
//   GET /bolao/editions  (auth) edições, com a vigente marcada
//                         (is_current).
//   GET /bolao/me/predictions (auth) ALIAS de GET /bolao/predictions
//                         — nome CANÔNICO (mesma família de
//                         /bolao/me e /bolao/me/history, que o front
//                         já usa). /bolao/predictions continua
//                         funcionando e não será removido.
//
// Edição vigente (is_current): a 'open' mais recente, se houver;
// senão a 'draft' mais recente; senão a mais recente (mesmo
// 'closed'). Hoje só existe o Carioca 2027 ('draft', criado pelo
// sync) — ele é a vigente até que uma edição 'open' apareça ou uma
// mais recente seja criada. Nada aqui muda status: abrir ou fechar
// edição é decisão de operação (B5/lançamento), não deste endpoint.
//
// Jogos são dados públicos, mas o endpoint é autenticado porque
// cada jogo carrega o palpite do usuário (ou null) — o palpite de
// terceiros NUNCA aparece: o LEFT JOIN filtra user_id = sub, o
// mesmo isolamento do GET /bolao/predictions (B3).
//
// Sem inventar hora: kickoff_at NULL continua NULL na resposta (a
// FERJ só publica a hora na tabela detalhada de janeiro de 2027);
// kickoff_date é a data da rodada. Nada é travado pela data — este
// endpoint só LISTA.
//
// Códigos: 401 sem token/inválido, 503 sem SUPABASE_URL/ANON_KEY
// (via requireBolaoAuth, mesmo padrão da B1/B3); 400 edition_id
// malformado; 404 edição inexistente ou nenhuma edição cadastrada.
// ---------------------------------------------------------------------------

interface BolaoEditionRow {
  id: string;
  name: string;
  season: string;
  status: string;
  created_at: string | Date;
}

interface BolaoMatchPrediction {
  id: string;
  home_score: number;
  away_score: number;
  locked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface BolaoMatchPublic {
  id: string;
  edition_id: string;
  round: number;
  home_team: string;
  away_team: string;
  kickoff_at: string | null;
  kickoff_date: string | null;
  venue: string | null;
  status: string;
  home_score: number | null;
  away_score: number | null;
  prediction: BolaoMatchPrediction | null;
}

// Edição vigente: 'open' mais recente; senão a não-'closed' mais
// recente; senão a mais recente. Determinístico (id ASC desempata
// created_at iguais). Nada aqui escreve status.
async function findBolaoCurrentEdition(): Promise<BolaoEditionRow | null> {
  const { rows } = await pool.query<BolaoEditionRow>(
    `SELECT id, name, season, status, created_at FROM bolao_editions
      ORDER BY CASE WHEN status = 'open' THEN 0
                    WHEN status <> 'closed' THEN 1
                    ELSE 2 END,
               created_at DESC, id ASC
      LIMIT 1`,
  );
  return rows[0] ?? null;
}

function toPublicEdition(row: BolaoEditionRow, isCurrent: boolean) {
  return {
    id: row.id,
    name: row.name,
    season: row.season,
    status: row.status,
    is_current: isCurrent,
    created_at: toIso(row.created_at) ?? '',
  };
}

async function handleBolaoEditions(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const current = await findBolaoCurrentEdition();
  const { rows } = await pool.query<BolaoEditionRow>(
    `SELECT id, name, season, status, created_at FROM bolao_editions
      ORDER BY created_at DESC, id ASC`,
  );
  return {
    editions: rows.map((r) => toPublicEdition(r, current !== null && r.id === current.id)),
  };
}

app.get('/bolao/editions', handleBolaoEditions);
app.get('/api/bolao/editions', handleBolaoEditions);

async function handleBolaoMatches(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireBolaoAuth(request, reply);
  if (!user) return;
  const query = request.query as Record<string, string | undefined>;
  const editionId = query.edition_id;
  if (editionId && !UUID_RE.test(editionId)) {
    return reply.code(400).send({ error: 'edition_id deve ser um UUID valido' });
  }
  const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100', 10) || 100, 1), 100);
  let edition: BolaoEditionRow | null = null;
  if (editionId) {
    const { rows } = await pool.query<BolaoEditionRow>(
      'SELECT id, name, season, status, created_at FROM bolao_editions WHERE id = $1',
      [editionId],
    );
    edition = rows[0] ?? null;
    if (!edition) return reply.code(404).send({ error: 'edicao nao encontrada' });
  } else {
    edition = await findBolaoCurrentEdition();
    if (!edition) return reply.code(404).send({ error: 'nenhuma edicao encontrada' });
  }
  const current = await findBolaoCurrentEdition();
  const { rows } = await pool.query<
    BolaoPredictionMatchRow & {
      p_id: string | null;
      p_home_score: number | null;
      p_away_score: number | null;
      p_locked_at: string | Date | null;
      p_created_at: string | Date | null;
      p_updated_at: string | Date | null;
    }
  >(
    // LEFT JOIN com user_id = sub: o jogo traz SÓ o palpite do
    // próprio usuário (ou null) — nunca o de terceiros.
    `SELECT m.id, m.edition_id, m.round, m.home_team, m.away_team,
            m.kickoff_at, m.kickoff_date, m.venue, m.status,
            m.home_score, m.away_score,
            p.id AS p_id, p.home_score AS p_home_score,
            p.away_score AS p_away_score, p.locked_at AS p_locked_at,
            p.created_at AS p_created_at, p.updated_at AS p_updated_at
       FROM bolao_matches m
       LEFT JOIN bolao_predictions p ON p.match_id = m.id AND p.user_id = $1
      WHERE m.edition_id = $2
      ORDER BY m.kickoff_at ASC NULLS LAST, m.kickoff_date ASC NULLS LAST,
               m.round ASC, m.id ASC
      LIMIT $3`,
    [user.id, edition.id, limit],
  );
  return {
    edition: toPublicEdition(edition, current !== null && edition.id === current.id),
    matches: rows.map((r): BolaoMatchPublic => ({
      id: r.id,
      edition_id: r.edition_id,
      round: r.round,
      home_team: r.home_team,
      away_team: r.away_team,
      kickoff_at: toIso(r.kickoff_at),
      kickoff_date: toDateOnly(r.kickoff_date),
      venue: r.venue,
      status: r.status,
      home_score: r.home_score,
      away_score: r.away_score,
      prediction:
        r.p_id === null
          ? null
          : {
              id: r.p_id,
              home_score: r.p_home_score ?? 0,
              away_score: r.p_away_score ?? 0,
              locked_at: toIso(r.p_locked_at),
              created_at: toIso(r.p_created_at) ?? '',
              updated_at: toIso(r.p_updated_at) ?? '',
            },
    })),
  };
}

app.get('/bolao/matches', handleBolaoMatches);
app.get('/api/bolao/matches', handleBolaoMatches);

// Alias canônico dos palpites do usuário (mesma família de
// /bolao/me e /bolao/me/history, que o front já usa): mesmo handler
// de GET /bolao/predictions — as duas rotas continuam funcionando.
app.get('/bolao/me/predictions', handleBolaoListPredictions);
app.get('/api/bolao/me/predictions', handleBolaoListPredictions);

/**
 * Sobe o servidor (PR E): escuta a porta PRIMEIRO e só depois dispara
 * os backfills (classificação + clusters singleton) em segundo plano.
 * Antes, o start era sequencial (migrate com backfills && seed && server)
 * e a porta só abria ~5,5 min depois do início no deploy — o Render
 * registrava "Port scan timeout". Agora o /health responde enquanto o
 * backfill roda, e o backfill nunca derruba o servidor: se o lease
 * estiver detido, ele é pulado com log; se falhar, vira status 'error'
 * em GET /ingestion/status e a próxima rodada de ingestão cobre os
 * artigos sem score. Exportada para o teste de ordem (listen antes do
 * backfill) — o bloco isMain abaixo só a chama no processo real.
 */
export async function startServer(): Promise<void> {
  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info({ port: config.port, msg: 'server_listening' });
  void runBackfills(pool);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  startServer().catch((err) => {
    app.log.error(err);
    void closePool();
    process.exit(1);
  });
}

export default app;
