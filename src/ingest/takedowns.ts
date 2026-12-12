// takedowns.ts — mecanismo de retirada imediata de conteúdo
// (Política Editorial, docs/POLITICA-EDITORIAL.md).
//
// Uma retirada ativa (`content_takedowns`, status 'active', migration
// 007) esconde o conteúdo de TODAS as áreas públicas e trava a
// (re)importação dele. O registro NUNCA é apagado: revogar uma
// retirada (nova autorização/fundamento) só muda o status para
// 'revoked' e preenche resolved_at — a auditoria permanece.
//
// content_ref: artigos usam o url_hash (sha256 da URL canônica —
// src/ingest/dedup.ts); vídeos usam o video_id do YouTube (11 chars).
// O endpoint de admin (POST /admin/takedowns) aceita a URL original
// e resolve para o ref, para o operador não precisar calcular hash.

import type pg from 'pg';
import { queryWithDeadlockRetry, READ_DEADLOCK_RETRY_OPTIONS } from '../db-retry.js';
import { urlHash } from './dedup.js';

export type TakedownKind = 'article' | 'video';
export type TakedownStatus = 'active' | 'revoked';

/** Bases de republicação integral (coluna articles.republication_basis).
 * 'excecao_art46' (migration 009) substitui
 * 'sem_autorizacao_presuncao_publica' (migration 007, rótulo errado):
 * a base é a exceção legal do art. 46, I, a da Lei 9.610/98 — não
 * presunção pela disponibilidade pública. Ver docs/DECISOES.md. */
export const REPUBLICATION_BASES = [
  'autorizacao_documentada',
  'licenca',
  'excecao_art46',
] as const;
export type RepublicationBasis = (typeof REPUBLICATION_BASES)[number];

export interface TakedownRecord {
  id: string;
  content_kind: TakedownKind;
  content_ref: string;
  source_slug: string | null;
  requested_by: string;
  requested_at: string;
  reason: string | null;
  status: TakedownStatus;
  resolved_at: string | null;
  notes: string | null;
}

// Fragmentos SQL para as consultas PÚBLICAS (server.ts): o conteúdo
// com retirada ativa some do feed, dos clusters, da busca, do detalhe
// e dos vídeos. O alias é `a` (articles) e `v` (videos) em todas as
// consultas do servidor — o fragmento depende disso. A tabela pode
// não existir antes da migration 007: as consultas públicas SEMPRE
// rodam depois do migrate no deploy, e os testes aplicam a 007 no
// beforeAll; não há fallback silencioso aqui (o erro seria visível).
export const ARTICLE_NOT_TAKEN_DOWN_SQL = `NOT EXISTS (SELECT 1 FROM content_takedowns t WHERE t.content_kind = 'article' AND t.content_ref = a.url_hash AND t.status = 'active')`;
export const VIDEO_NOT_TAKEN_DOWN_SQL = `NOT EXISTS (SELECT 1 FROM content_takedowns t WHERE t.content_kind = 'video' AND t.content_ref = v.video_id AND t.status = 'active')`;

/** True quando há retirada ativa para o artigo (por url_hash). */
export async function isArticleTakenDown(pool: pg.Pool, urlHashValue: string): Promise<boolean> {
  try {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(
      pool,
      `SELECT COUNT(*) AS n FROM content_takedowns
        WHERE content_kind = 'article' AND content_ref = $1 AND status = 'active'`,
      [urlHashValue],
      READ_DEADLOCK_RETRY_OPTIONS,
    );
    return Number(rows[0]?.n ?? 0) > 0;
  } catch {
    // Deadlock transitório já repetiu dentro do helper (tentativas
    // curtas de leitura) antes de cair aqui.
    // Fail-open documentado: sem a tabela (migration 007 ainda não
    // aplicada — ex.: banco antigo antes do migrate do deploy) NÃO
    // pode existir retirada nenhuma, então "não retirado" é a
    // resposta correta, não um chute. Erro transitório de conexão
    // também cai aqui — e o INSERT seguinte falharia do mesmo jeito,
    // então nada é mascarado em produção.
    return false;
  }
}

/** True quando há retirada ativa para o vídeo (por video_id). */
export async function isVideoTakenDown(pool: pg.Pool, videoId: string): Promise<boolean> {
  try {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(
      pool,
      `SELECT COUNT(*) AS n FROM content_takedowns
        WHERE content_kind = 'video' AND content_ref = $1 AND status = 'active'`,
      [videoId],
      READ_DEADLOCK_RETRY_OPTIONS,
    );
    return Number(rows[0]?.n ?? 0) > 0;
  } catch {
    // Mesmo fail-open do isArticleTakenDown (ver acima).
    return false;
  }
}

/** Quantas retiradas ativas existem (best-effort em /ingestion/status). */
export async function countActiveTakedowns(pool: pg.Pool): Promise<number> {
  const { rows } = await queryWithDeadlockRetry<{ n: string }>(
    pool,
    `SELECT COUNT(*) AS n FROM content_takedowns WHERE status = 'active'`,
    [],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return Number(rows[0]?.n ?? 0);
}

export interface RegisterTakedownInput {
  content_kind: TakedownKind;
  content_ref: string;
  source_slug?: string | null;
  requested_by: string;
  reason?: string | null;
  notes?: string | null;
}

/**
 * Registra uma retirada. Idempotente: se já existe retirada ativa
 * para o mesmo conteúdo, devolve a existente (sem duplicar) com
 * `created: false`. O registro é a auditoria — nunca é apagado.
 */
export async function registerTakedown(
  pool: pg.Pool,
  input: RegisterTakedownInput,
): Promise<{ record: TakedownRecord; created: boolean }> {
  const ref = input.content_ref.trim();
  if (!ref) throw new Error('content_ref vazio');
  if (!input.requested_by.trim()) throw new Error('requested_by vazio');
  const inserted = await queryWithDeadlockRetry<TakedownRecord>(pool,
    `INSERT INTO content_takedowns
       (content_kind, content_ref, source_slug, requested_by, reason, notes)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (content_kind, content_ref) WHERE status = 'active' DO NOTHING
     RETURNING id, content_kind, content_ref, source_slug, requested_by,
               requested_at, reason, status, resolved_at, notes`,
    [
      input.content_kind,
      ref,
      input.source_slug ?? null,
      input.requested_by.trim(),
      input.reason ?? null,
      input.notes ?? null,
    ],
  );
  if (inserted.rows[0]) return { record: inserted.rows[0], created: true };
  const { rows } = await queryWithDeadlockRetry<TakedownRecord>(pool,
    `SELECT id, content_kind, content_ref, source_slug, requested_by,
            requested_at, reason, status, resolved_at, notes
       FROM content_takedowns
      WHERE content_kind = $1 AND content_ref = $2 AND status = 'active'
      ORDER BY requested_at DESC LIMIT 1`,
    [input.content_kind, ref],
  );
  if (!rows[0]) throw new Error('retirada nao encontrada apos insert sem conflito');
  return { record: rows[0], created: false };
}

/**
 * Revoga uma retirada (nova autorização/fundamento adequado): o
 * conteúdo volta a ser exibível e reimportável, mas o registro
 * continua existindo (status 'revoked', resolved_at preenchido).
 * Idempotente: revogar duas vezes devolve o mesmo registro.
 */
export async function revokeTakedown(
  pool: pg.Pool,
  id: string,
): Promise<TakedownRecord | null> {
  const { rows } = await queryWithDeadlockRetry<TakedownRecord>(pool,
    `UPDATE content_takedowns
        SET status = 'revoked', resolved_at = COALESCE(resolved_at, now())
      WHERE id = $1
      RETURNING id, content_kind, content_ref, source_slug, requested_by,
                requested_at, reason, status, resolved_at, notes`,
    [id],
  );
  return rows[0] ?? null;
}

/** Lista as retiradas (auditoria interna), mais recentes primeiro. */
export async function listTakedowns(
  pool: pg.Pool,
  limit = 100,
): Promise<TakedownRecord[]> {
  const { rows } = await queryWithDeadlockRetry<TakedownRecord>(pool,
    `SELECT id, content_kind, content_ref, source_slug, requested_by,
            requested_at, reason, status, resolved_at, notes
       FROM content_takedowns
      ORDER BY requested_at DESC, id DESC
      LIMIT $1`,
    [Math.min(Math.max(limit, 1), 500)],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  return rows;
}

/**
 * Resolve o content_ref a partir do que o operador informa.
 * Artigos: aceita a URL original (vira url_hash pela mesma
 * canonicalização do dedup) ou o url_hash direto (64 hex).
 * Vídeos: aceita o video_id (11 chars) ou a URL watch/shorts.
 */
export function resolveContentRef(
  contentKind: TakedownKind,
  input: { content_ref?: string; url?: string },
): string | null {
  const ref = (input.content_ref ?? '').trim();
  const url = (input.url ?? '').trim();
  if (contentKind === 'article') {
    if (/^[0-9a-f]{64}$/i.test(ref)) return ref.toLowerCase();
    if (url) return urlHash(url);
    return null;
  }
  if (/^[0-9A-Za-z_-]{11}$/.test(ref)) return ref;
  if (url) return extractVideoIdFromUrl(url);
  return null;
}

/** Extrai o video_id de uma URL watch/shorts do YouTube. */
export function extractVideoIdFromUrl(url: string): string | null {
  try {
    const u = new URL(url.trim());
    const v = u.searchParams.get('v');
    if (v && /^[0-9A-Za-z_-]{11}$/.test(v)) return v;
    const shorts = u.pathname.match(/\/shorts\/([0-9A-Za-z_-]{11})/);
    if (shorts) return shorts[1];
  } catch {
    return null;
  }
  return null;
}
