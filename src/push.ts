// push.ts — notificações Web Push (autorização de Marlon,
// 2026-12-11: "Mercado da bola é a notificação prioritária,
// informações pré jogos também").
//
// Como funciona:
// - Assinatura anônima por aparelho (push_subscriptions, migration
//   017): o front assina com a chave pública VAPID e manda o
//   PushSubscriptionJSON para POST /push/subscriptions. Sem cadastro
//   de usuário — é o modelo do Web Push.
// - Disparo ao fim da rodada de ingestão, DEPOIS da classificação
//   (src/server.ts, runIngestInBackground): só então a categoria
//   principal e a relevância existem (na ingestão o artigo nasce com
//   a categoria default da fonte, "outros"). Best-effort: falha de
//   push nunca derruba ingestão nem servidor.
// - Categorias prioritárias (slugs reais de config/categories.json):
//   "mercado-da-bola" (prioridade 1) e "jogo" (prioridade 2). NÃO
//   existe categoria "pré-jogo": a regra do pré-jogo é categoria
//   principal "jogo" + sinal de pré-jogo no título/trecho
//   (escalação, desfalque, provável, relacionados, arbitragem,
//   ingressos, onde assistir...). Pós-jogo (placar, vitória,
//   derrota) NÃO notifica — o pedido foi informação ANTES do jogo.
//   A lista de sinais vive aqui (PRE_MATCH_SIGNALS) e é decisão
//   registrada em docs/DECISOES.md; alargar é editar a lista.
// - Só artigo visível no feed notifica: relevância >= feed_cutoff
//   (50), sem needs_review, sem retirada ativa — o mesmo critério do
//   /feed. Notificar o que o portal não mostra seria spam com link
//   para matéria invisível.
// - Dedup por cluster (push_notifications): a mesma notícia vinda de
//   fontes diferentes entra no mesmo cluster e gera UM aviso. O
//   registro é reivindicado ANTES do envio (INSERT ... ON CONFLICT
//   DO NOTHING): se o envio falhar para todo mundo, o cluster não é
//   re-tentado na rodada seguinte — preferimos perder um aviso a
//   arriscar aviso duplicado (spam faz a pessoa desativar).
// - Teto de frequência por aparelho: no máximo PUSH_MAX_PER_HOUR
//   (padrão 3) avisos por hora por assinatura, contado em
//   push_deliveries; e no máximo PUSH_MAX_PER_RUN (padrão 3)
//   clusters por rodada. A coleta roda a cada 10 min — sem teto, um
//   dia de mercado agitado viraria dezenas de avisos.
// - Janela de frescor: só artigo coletado nas últimas 2h e publicado
//   nas últimas 24h é candidato. Sem isso, o primeiro deploy (ou um
//   backfill) notificaria o estoque antigo de uma vez.
// - VAPID por ambiente (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
//   VAPID_SUBJECT). A privada NUNCA é commitada, logada ou exibida;
//   a pública sai por GET /push/vapid-public-key para o front. Sem
//   as envs, o disparo fica desligado de forma graciosa (log claro,
//   zero envio) e os endpoints de assinatura respondem 503 — o
//   front nem deve oferecer o botão sem a chave pública.
// - Assinatura morta: push service responde 404/410 (aparelho
//   desinstalou/revogou) → a assinatura é removida na hora. Outras
//   falhas só marcam last_failure_at/failure_count.

import type pg from 'pg';
import webpush from 'web-push';
import { normalizeTitle } from './ingest/dedup.js';
import { displayPrimarySource } from './ingest/fonte.js';
import { ARTICLE_NOT_TAKEN_DOWN_SQL } from './ingest/takedowns.js';

/** Slugs reais (config/categories.json), em ordem de prioridade. */
export const PUSH_PRIORITY_CATEGORIES = ['mercado-da-bola', 'jogo'] as const;

/**
 * Sinais de pré-jogo (texto normalizado: sem acento, minúsculas).
 * Só valem dentro da categoria principal "jogo": é o recorte que
 * separa "informação pré-jogo" (escalação, desfalque, arbitragem,
 * ingressos) de pós-jogo (placar, vitória, derrota), que não
 * notifica. Decisão registrada em docs/DECISOES.md.
 */
export const PRE_MATCH_SIGNALS = [
  'pre jogo',
  'escalacao',
  'provavel escalacao',
  'time provavel',
  'desfalque',
  'desfalca',
  'relacionados',
  'arbitragem',
  'ingresso',
  'ingressos',
  'onde assistir',
  'concentracao',
  'treino fechado',
  'ultimo treino',
] as const;

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushConfig {
  vapid: VapidConfig | null;
  appUrl: string;
  maxPerHour: number;
  maxPerRun: number;
}

function envPositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Configuração do push a partir do ambiente. Sem VAPID_PUBLIC_KEY +
 * VAPID_PRIVATE_KEY, `vapid` é null e tudo fica desligado de forma
 * graciosa. VAPID_SUBJECT é o contato exigido pelo protocolo
 * (mailto: ou URL https:); sem ele, usa a URL do portal — mas o
 * passo manual pede os três (ver docs/DEPLOY.md).
 */
export function loadPushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig {
  const appUrl = (env.PUSH_APP_URL || 'https://vasnoticias.vercel.app').replace(/\/+$/, '');
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() || '';
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() || '';
  const subject = env.VAPID_SUBJECT?.trim() || appUrl;
  const vapid =
    publicKey && privateKey && /^(mailto:|https:\/\/)/.test(subject)
      ? { publicKey, privateKey, subject }
      : null;
  return {
    vapid,
    appUrl,
    maxPerHour: envPositiveInt(env.PUSH_MAX_PER_HOUR, 3),
    maxPerRun: envPositiveInt(env.PUSH_MAX_PER_RUN, 3),
  };
}

export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Valida o PushSubscriptionJSON que o navegador produz:
 * { endpoint, expirationTime, keys: { p256dh, auth } }.
 * Endpoint só https (push service de verdade), chaves em base64url
 * com tamanhos plausíveis (p256dh é um ponto P-256 não comprimido:
 * 65 bytes → 87 chars; auth é um segredo de 16 bytes → 22 chars).
 */
export function validatePushSubscription(
  body: unknown,
): { ok: true; value: PushSubscriptionInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'corpo invalido' };
  const b = body as Record<string, unknown>;
  const endpoint = typeof b.endpoint === 'string' ? b.endpoint.trim() : '';
  if (!endpoint || endpoint.length > 2048) return { ok: false, error: 'endpoint invalido' };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, error: 'endpoint invalido' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'endpoint precisa ser https' };
  const keys = (b.keys ?? {}) as Record<string, unknown>;
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
  if (!BASE64URL_RE.test(p256dh) || p256dh.length < 80 || p256dh.length > 120) {
    return { ok: false, error: 'keys.p256dh invalida' };
  }
  if (!BASE64URL_RE.test(auth) || auth.length < 16 || auth.length > 64) {
    return { ok: false, error: 'keys.auth invalida' };
  }
  const userAgent =
    typeof b.user_agent === 'string' && b.user_agent.trim()
      ? b.user_agent.trim().slice(0, 512)
      : null;
  return { ok: true, value: { endpoint, p256dh, auth, userAgent } };
}

/** Assina (ou atualiza) um aparelho. Upsert pelo endpoint. */
export async function upsertPushSubscription(
  pool: pg.Pool,
  input: PushSubscriptionInput,
): Promise<{ id: string; created: boolean }> {
  const { rows } = await pool.query<{ id: string; created: boolean }>(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE
        SET p256dh = EXCLUDED.p256dh,
            auth = EXCLUDED.auth,
            user_agent = COALESCE(EXCLUDED.user_agent, push_subscriptions.user_agent),
            updated_at = now(),
            failure_count = 0
     RETURNING id, (xmax = 0) AS created`,
    [input.endpoint, input.p256dh, input.auth, input.userAgent],
  );
  return rows[0];
}

/** Cancela a assinatura de um aparelho. Idempotente. */
export async function deletePushSubscription(
  pool: pg.Pool,
  endpoint: string,
): Promise<boolean> {
  const res = await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [
    endpoint,
  ]);
  return (res.rowCount ?? 0) > 0;
}

/** O artigo é informação pré-jogo? (só faz sentido dentro de "jogo") */
export function isPreMatchArticle(title: string, excerpt: string): boolean {
  const text = ` ${normalizeTitle(`${title} ${excerpt}`)} `;
  return PRE_MATCH_SIGNALS.some((s) => text.includes(` ${s} `));
}

/**
 * A categoria principal notifica? Mercado sempre; jogo só com sinal
 * de pré-jogo. Qualquer outra categoria, nunca.
 */
export function isPriorityArticle(
  primaryCategory: string,
  title: string,
  excerpt: string,
): boolean {
  if (primaryCategory === 'mercado-da-bola') return true;
  if (primaryCategory === 'jogo') return isPreMatchArticle(title, excerpt);
  return false;
}

export interface PushCandidate {
  clusterId: string;
  articleId: string;
  title: string;
  excerpt: string;
  category: string;
  sourceName: string;
  relevance: number;
}

const CATEGORY_LABEL: Record<string, string> = {
  'mercado-da-bola': 'Mercado da bola',
  jogo: 'Pré-jogo',
};

/**
 * Payload da notificação (contrato com o service worker do front):
 * título curto com a categoria, corpo com a chamada real do artigo,
 * URL do detalhe no portal e ícone estável. Nada inventado: título
 * e fonte vêm do artigo; a fonte exibida é só a primária (regra do
 * Netvasco). O app hoje não tem rota de detalhe (o detalhe é estado
 * interno) — a URL usa ?artigo=<id> e o front da etapa seguinte lê
 * o parâmetro e abre o detalhe; documentado na PR.
 */
export function buildPushPayload(candidate: PushCandidate, appUrl: string) {
  const label = CATEGORY_LABEL[candidate.category] ?? candidate.category;
  return {
    title: `Vasco News — ${label}`,
    body: candidate.title,
    icon: `${appUrl}/icon.svg`,
    tag: candidate.clusterId,
    url: `${appUrl}/?artigo=${candidate.articleId}`,
    data: {
      article_id: candidate.articleId,
      cluster_id: candidate.clusterId,
      category: candidate.category,
      source: candidate.sourceName,
      url: `${appUrl}/?artigo=${candidate.articleId}`,
    },
  };
}

export type PushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
) => Promise<{ statusCode: number }>;

function defaultSender(vapid: VapidConfig): PushSender {
  webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  return async (subscription, payload) => {
    const res = await webpush.sendNotification(subscription, payload, {
      TTL: 60 * 60,
      urgency: 'high',
    });
    return { statusCode: res.statusCode };
  };
}

export interface PushDispatchStats {
  enabled: boolean;
  candidates: number;
  notifiedClusters: number;
  sent: number;
  skippedCap: number;
  removedDead: number;
  failed: number;
}

interface CandidateRow {
  cluster_id: string;
  article_id: string;
  title: string;
  excerpt: string;
  primary_category: string;
  relevance_score: number;
  source_slug: string;
  source_name: string;
  primary_source: string | null;
}

/**
 * Dispara as notificações dos clusters prioritários ainda não
 * avisados. Chamado ao fim da rodada de ingestão, depois da
 * classificação (best-effort — quem chama envolve em try/catch).
 * `sender` é injetável para teste (nenhum push real em teste).
 */
export async function dispatchPushNotifications(
  pool: pg.Pool,
  opts: {
    config?: PushConfig;
    sender?: PushSender;
    feedCutoff?: number;
    now?: Date;
  } = {},
): Promise<PushDispatchStats> {
  const config = opts.config ?? loadPushConfig();
  const stats: PushDispatchStats = {
    enabled: Boolean(config.vapid),
    candidates: 0,
    notifiedClusters: 0,
    sent: 0,
    skippedCap: 0,
    removedDead: 0,
    failed: 0,
  };
  if (!config.vapid) {
    // Desligado de forma graciosa: sem as chaves VAPID no ambiente,
    // nenhum envio é tentado e nada quebra — só o log deixa claro.
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'warn',
        msg: 'push_disabled',
        detail: 'VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY ausentes: notificacoes desligadas',
      }),
    );
    return stats;
  }

  const now = opts.now ?? new Date();
  const feedCutoff = opts.feedCutoff ?? 50;

  // Candidatos: artigo visível (mesmo critério do /feed), categoria
  // principal prioritária, fresco (coletado há <= 2h, publicado há
  // <= 24h), cluster ainda não avisado. Um artigo por cluster: o de
  // maior relevância (desempate: publicado antes, id) — o mesmo
  // critério de representante do /feed.
  const { rows } = await pool.query<CandidateRow>(
    `SELECT cluster_id, article_id, title, excerpt, primary_category,
            relevance_score, source_slug, source_name, primary_source
       FROM (
         SELECT ac.cluster_id,
                a.id AS article_id, a.title, a.excerpt,
                sc.primary_category, sc.relevance_score,
                s.slug AS source_slug, s.name AS source_name,
                a.primary_source,
                ROW_NUMBER() OVER (
                  PARTITION BY ac.cluster_id
                  ORDER BY sc.relevance_score DESC,
                           a.published_at ASC NULLS LAST, a.id ASC
                ) AS rn
           FROM article_clusters ac
           JOIN articles a ON a.id = ac.article_id
           JOIN sources s ON s.id = a.source_id
           JOIN article_scores sc ON sc.article_id = a.id
          WHERE sc.primary_category = ANY($1)
            AND sc.relevance_score >= $2
            AND NOT COALESCE(sc.needs_review, false)
            AND a.fetched_at >= $3::timestamptz - interval '2 hours'
            AND (a.published_at IS NULL
                 OR a.published_at >= $3::timestamptz - interval '24 hours')
            AND ${ARTICLE_NOT_TAKEN_DOWN_SQL}
            AND NOT EXISTS (
              SELECT 1 FROM push_notifications pn WHERE pn.cluster_id = ac.cluster_id
            )
       ) ranked
      WHERE rn = 1
      ORDER BY CASE primary_category WHEN 'mercado-da-bola' THEN 0 ELSE 1 END,
               relevance_score DESC`,
    [[...PUSH_PRIORITY_CATEGORIES], feedCutoff, now.toISOString()],
  );

  const candidates: PushCandidate[] = rows
    .filter((r) => isPriorityArticle(r.primary_category, r.title, r.excerpt))
    .slice(0, config.maxPerRun)
    .map((r) => ({
      clusterId: r.cluster_id,
      articleId: r.article_id,
      title: r.title,
      excerpt: r.excerpt,
      category: r.primary_category,
      sourceName:
        (r.primary_source ? displayPrimarySource(r.primary_source) : null) ?? r.source_name,
      relevance: r.relevance_score,
    }));
  stats.candidates = candidates.length;
  if (candidates.length === 0) return stats;

  const { rows: subscriptions } = await pool.query<{
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    recent_deliveries: string;
  }>(
    `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth,
            (SELECT count(*) FROM push_deliveries pd
              WHERE pd.subscription_id = ps.id
                AND pd.sent_at >= $1::timestamptz - interval '1 hour') AS recent_deliveries
       FROM push_subscriptions ps`,
    [now.toISOString()],
  );
  // Sem assinantes, não reivindica o cluster: quando alguém assinar,
  // a matéria fresca ainda pode avisar na rodada seguinte (dentro da
  // janela de 2h). Reivindicar sem enviar queimaria o aviso.
  if (subscriptions.length === 0) return stats;

  const sender = opts.sender ?? defaultSender(config.vapid);
  const sentThisRun = new Map<string, number>();
  const removedIds = new Set<string>();

  for (const candidate of candidates) {
    // Reivindica o cluster ANTES de enviar (dedup entre rodadas e
    // instâncias). Quem perde a corrida não envia nada.
    const claim = await pool.query(
      `INSERT INTO push_notifications (cluster_id, article_id, category)
       VALUES ($1, $2, $3) ON CONFLICT (cluster_id) DO NOTHING`,
      [candidate.clusterId, candidate.articleId, candidate.category],
    );
    if ((claim.rowCount ?? 0) === 0) continue;
    stats.notifiedClusters++;

    const payload = JSON.stringify(buildPushPayload(candidate, config.appUrl));
    for (const sub of subscriptions) {
      if (removedIds.has(sub.id)) continue;
      const recent = Number(sub.recent_deliveries) + (sentThisRun.get(sub.id) ?? 0);
      if (recent >= config.maxPerHour) {
        stats.skippedCap++;
        continue;
      }
      try {
        await sender(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
        );
        stats.sent++;
        sentThisRun.set(sub.id, (sentThisRun.get(sub.id) ?? 0) + 1);
        await pool.query(
          `INSERT INTO push_deliveries (subscription_id, cluster_id)
           VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [sub.id, candidate.clusterId],
        );
        await pool.query(
          `UPDATE push_subscriptions
              SET last_success_at = now(), failure_count = 0, updated_at = now()
            WHERE id = $1`,
          [sub.id],
        );
      } catch (err) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          // Assinatura morta (app desinstalado, permissão revogada):
          // remove na hora para nunca mais tentar.
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
          removedIds.add(sub.id);
          stats.removedDead++;
        } else {
          stats.failed++;
          await pool.query(
            `UPDATE push_subscriptions
                SET last_failure_at = now(),
                    failure_count = failure_count + 1,
                    updated_at = now()
              WHERE id = $1`,
            [sub.id],
          );
        }
      }
    }
  }

  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'info',
      msg: 'push_dispatch_done',
      ...stats,
    }),
  );
  return stats;
}
