// mercado.ts — Radar do Mercado da Bola (migration 018).
//
// Autorização de Marlon (2026-12-11): aba nova do portal com as
// movimentações de mercado acompanhadas em curadoria MANUAL aprovada
// por ele — nada de extração automática publicando status de
// negociação. Este módulo é o domínio: validação (status × direção),
// leitura pública agrupada e a escrita da curadoria. As rotas HTTP
// vivem em src/server.ts (GET /mercado público; /admin/mercado com o
// token administrativo, mesmo padrão dos takedowns).
//
// Status por direção:
//   chegando: sondado → negociando → encaminhado → contratado
//   saindo:   sondado → negociando → encaminhado → vendido
// "Contratado"/"vendido" são os fechados e ganham destaque na
// ordenação pública. Status inválido para a direção não grava — a
// validação roda aqui e o CHECK da migration 018 é a segunda trava.
//
// Sem foto hospedada: photo_url, quando existir, é só URL externa
// oficial (https); nunca baixar/hospedar mídia de terceiros. Sem
// foto, o front usa avatar de iniciais.

import type pg from 'pg';

export const MERCADO_DIRECTIONS = ['chegando', 'saindo'] as const;
export type MercadoDirection = (typeof MERCADO_DIRECTIONS)[number];

export const MERCADO_STATUSES = [
  'sondado',
  'negociando',
  'encaminhado',
  'contratado',
  'vendido',
] as const;
export type MercadoStatus = (typeof MERCADO_STATUSES)[number];

export const STATUSES_BY_DIRECTION: Record<MercadoDirection, readonly MercadoStatus[]> = {
  chegando: ['sondado', 'negociando', 'encaminhado', 'contratado'],
  saindo: ['sondado', 'negociando', 'encaminhado', 'vendido'],
};

/** Status fechado (negociação concluída) — destaque na ordenação. */
export function isClosedStatus(status: MercadoStatus): boolean {
  return status === 'contratado' || status === 'vendido';
}

export function isValidStatusForDirection(
  direction: MercadoDirection,
  status: MercadoStatus,
): boolean {
  return STATUSES_BY_DIRECTION[direction].includes(status);
}

export interface MercadoMovimentacao {
  id: string;
  player_name: string;
  position: string | null;
  current_club: string | null;
  direction: MercadoDirection;
  status: MercadoStatus;
  note: string | null;
  article_id: string | null;
  article_url: string | null;
  photo_url: string | null;
  sort_order: number;
  featured: boolean;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface MercadoInput {
  player_name: string;
  position: string | null;
  current_club: string | null;
  direction: MercadoDirection;
  status: MercadoStatus;
  note: string | null;
  article_id: string | null;
  article_url: string | null;
  photo_url: string | null;
  sort_order: number;
  featured: boolean;
  active: boolean;
}

export type MercadoPatch = Partial<MercadoInput>;

type Validation<T> = { ok: true; value: T } | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function optionalText(
  value: unknown,
  field: string,
  maxLength: number,
): Validation<string | null | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: `${field} deve ser texto` };
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    return { ok: false, error: `${field} deve ter no maximo ${maxLength} caracteres` };
  }
  return { ok: true, value: trimmed === '' ? null : trimmed };
}

function optionalHttpsUrl(
  value: unknown,
  field: string,
): Validation<string | null | undefined> {
  const text = optionalText(value, field, 2048);
  if (!text.ok || text.value === undefined || text.value === null) return text;
  let url: URL;
  try {
    url = new URL(text.value);
  } catch {
    return { ok: false, error: `${field} deve ser uma URL valida` };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: `${field} deve ser https` };
  }
  return { ok: true, value: text.value };
}

/**
 * Valida o corpo da curadoria. Sem `partial`, exige os campos de
 * criação (player_name, direction, status) e aplica os padrões dos
 * opcionais. Com `partial` (edição), só os campos presentes entram —
 * a combinação status × direção da edição é conferida contra a linha
 * atual em updateMovimentacao, porque o patch pode trazer só um dos
 * dois. Campos desconhecidos são ignorados.
 */
export function validateMercadoInput(
  body: unknown,
  opts: { partial: false },
): Validation<MercadoInput>;
export function validateMercadoInput(
  body: unknown,
  opts: { partial: true },
): Validation<MercadoPatch>;
export function validateMercadoInput(
  body: unknown,
  opts: { partial: boolean },
): Validation<MercadoInput | MercadoPatch> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'corpo deve ser um objeto JSON' };
  }
  const raw = body as Record<string, unknown>;
  const patch: MercadoPatch = {};

  if (raw.player_name !== undefined || !opts.partial) {
    const name = optionalText(raw.player_name, 'player_name', 120);
    if (!name.ok) return name;
    if (!name.value) return { ok: false, error: 'player_name obrigatorio' };
    patch.player_name = name.value;
  }

  const position = optionalText(raw.position, 'position', 60);
  if (!position.ok) return position;
  if (position.value !== undefined) patch.position = position.value;

  const club = optionalText(raw.current_club, 'current_club', 120);
  if (!club.ok) return club;
  if (club.value !== undefined) patch.current_club = club.value;

  if (raw.direction !== undefined || !opts.partial) {
    if (
      typeof raw.direction !== 'string' ||
      !(MERCADO_DIRECTIONS as readonly string[]).includes(raw.direction)
    ) {
      return { ok: false, error: "direction deve ser 'chegando' ou 'saindo'" };
    }
    patch.direction = raw.direction as MercadoDirection;
  }

  if (raw.status !== undefined || !opts.partial) {
    if (
      typeof raw.status !== 'string' ||
      !(MERCADO_STATUSES as readonly string[]).includes(raw.status)
    ) {
      return {
        ok: false,
        error: `status deve ser um de: ${MERCADO_STATUSES.join(', ')}`,
      };
    }
    patch.status = raw.status as MercadoStatus;
  }

  // Na criação os dois estão presentes: a combinação já é conferida
  // aqui. Na edição, updateMovimentacao confere o resultado mesclado.
  if (!opts.partial && patch.direction && patch.status) {
    if (!isValidStatusForDirection(patch.direction, patch.status)) {
      return {
        ok: false,
        error: `status '${patch.status}' nao vale para direction '${patch.direction}' (validos: ${STATUSES_BY_DIRECTION[patch.direction].join(', ')})`,
      };
    }
  }

  const note = optionalText(raw.note, 'note', 280);
  if (!note.ok) return note;
  if (note.value !== undefined) patch.note = note.value;

  if (raw.article_id !== undefined) {
    if (raw.article_id === null || raw.article_id === '') {
      patch.article_id = null;
    } else if (typeof raw.article_id === 'string' && UUID_RE.test(raw.article_id.trim())) {
      patch.article_id = raw.article_id.trim();
    } else {
      return { ok: false, error: 'article_id deve ser um UUID ou null' };
    }
  }

  const articleUrl = optionalHttpsUrl(raw.article_url, 'article_url');
  if (!articleUrl.ok) return articleUrl;
  if (articleUrl.value !== undefined) patch.article_url = articleUrl.value;

  const photoUrl = optionalHttpsUrl(raw.photo_url, 'photo_url');
  if (!photoUrl.ok) return photoUrl;
  if (photoUrl.value !== undefined) patch.photo_url = photoUrl.value;

  if (raw.sort_order !== undefined) {
    if (
      typeof raw.sort_order !== 'number' ||
      !Number.isInteger(raw.sort_order) ||
      raw.sort_order < -10000 ||
      raw.sort_order > 10000
    ) {
      return { ok: false, error: 'sort_order deve ser um inteiro entre -10000 e 10000' };
    }
    patch.sort_order = raw.sort_order;
  }

  for (const field of ['featured', 'active'] as const) {
    if (raw[field] !== undefined) {
      if (typeof raw[field] !== 'boolean') {
        return { ok: false, error: `${field} deve ser true ou false` };
      }
      patch[field] = raw[field] as boolean;
    }
  }

  if (opts.partial) return { ok: true, value: patch };

  return {
    ok: true,
    value: {
      position: null,
      current_club: null,
      note: null,
      article_id: null,
      article_url: null,
      photo_url: null,
      sort_order: 0,
      featured: false,
      active: true,
      ...patch,
    } as MercadoInput,
  };
}

interface MercadoRow {
  id: string;
  player_name: string;
  position: string | null;
  current_club: string | null;
  direction: MercadoDirection;
  status: MercadoStatus;
  note: string | null;
  article_id: string | null;
  article_url: string | null;
  photo_url: string | null;
  sort_order: number;
  featured: boolean;
  active: boolean;
  created_at: string | Date;
  updated_at: string | Date;
}

function toMovimentacao(row: MercadoRow): MercadoMovimentacao {
  const iso = (v: string | Date) => (v instanceof Date ? v.toISOString() : v);
  return { ...row, created_at: iso(row.created_at), updated_at: iso(row.updated_at) };
}

const COLUMNS = `id, player_name, position, current_club, direction, status,
  note, article_id, article_url, photo_url, sort_order, featured, active,
  created_at, updated_at`;

// Ordenação pública: fechadas (contratado/vendido) primeiro, depois
// destaque manual (featured, sort_order) e por atualização mais
// recente — a ordem pedida para o Radar.
const PUBLIC_ORDER = `ORDER BY
  (status IN ('contratado', 'vendido')) DESC,
  featured DESC,
  sort_order ASC,
  updated_at DESC,
  created_at DESC`;

/** Leitura pública: só ativas, agrupadas chegando/saindo. */
export async function listPublicMercado(
  pool: pg.Pool,
): Promise<Record<MercadoDirection, MercadoMovimentacao[]>> {
  const { rows } = await pool.query<MercadoRow>(
    `SELECT ${COLUMNS} FROM mercado_movimentacoes WHERE active ${PUBLIC_ORDER}`,
  );
  const grouped: Record<MercadoDirection, MercadoMovimentacao[]> = {
    chegando: [],
    saindo: [],
  };
  for (const row of rows) grouped[row.direction].push(toMovimentacao(row));
  return grouped;
}

/** Curadoria: todas, inclusive inativas, na mesma ordem pública. */
export async function listAdminMercado(pool: pg.Pool): Promise<MercadoMovimentacao[]> {
  const { rows } = await pool.query<MercadoRow>(
    `SELECT ${COLUMNS} FROM mercado_movimentacoes ${PUBLIC_ORDER}`,
  );
  return rows.map(toMovimentacao);
}

export async function createMovimentacao(
  pool: pg.Pool,
  input: MercadoInput,
): Promise<MercadoMovimentacao> {
  const { rows } = await pool.query<MercadoRow>(
    `INSERT INTO mercado_movimentacoes
       (player_name, position, current_club, direction, status, note,
        article_id, article_url, photo_url, sort_order, featured, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${COLUMNS}`,
    [
      input.player_name,
      input.position,
      input.current_club,
      input.direction,
      input.status,
      input.note,
      input.article_id,
      input.article_url,
      input.photo_url,
      input.sort_order,
      input.featured,
      input.active,
    ],
  );
  return toMovimentacao(rows[0]);
}

export type UpdateResult =
  | { ok: true; movimentacao: MercadoMovimentacao }
  | { ok: false; error: string; notFound?: boolean };

/**
 * Edição parcial da curadoria. Confere a combinação status × direção
 * do RESULTADO mesclado (o patch pode mudar só um dos dois) antes de
 * gravar — combinação inválida não grava nada.
 *
 * Leitura + validação + escrita rodam numa transação com
 * SELECT ... FOR UPDATE: edições simultâneas da mesma movimentação
 * serializam na linha, então a segunda relê o estado já editado e a
 * validação do resultado mesclado enxerga a edição anterior (sem a
 * trava, duas edições válidas isoladas — ex.: uma muda a direção,
 * outra muda o status — poderiam se intercalar e montar uma
 * combinação inválida, recusada só pelo CHECK, ou perder uma
 * atualização). Comportamento externo inalterado.
 */
export async function updateMovimentacao(
  pool: pg.Pool,
  id: string,
  patch: MercadoPatch,
): Promise<UpdateResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: existing } = await client.query<MercadoRow>(
      `SELECT ${COLUMNS} FROM mercado_movimentacoes WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (existing.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'movimentacao nao encontrada', notFound: true };
    }
    const current = toMovimentacao(existing[0]);
    const direction = patch.direction ?? current.direction;
    const status = patch.status ?? current.status;
    if (!isValidStatusForDirection(direction, status)) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        error: `status '${status}' nao vale para direction '${direction}' (validos: ${STATUSES_BY_DIRECTION[direction].join(', ')})`,
      };
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(patch)) {
      values.push(value);
      fields.push(`${field} = $${values.length}`);
    }
    values.push(id);
    const { rows } = await client.query<MercadoRow>(
      `UPDATE mercado_movimentacoes
          SET ${fields.length > 0 ? `${fields.join(', ')}, ` : ''}updated_at = now()
        WHERE id = $${values.length}
        RETURNING ${COLUMNS}`,
      values,
    );
    await client.query('COMMIT');
    return { ok: true, movimentacao: toMovimentacao(rows[0]) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Desativar/ativar: inativa some da leitura pública, sem apagar. */
export async function setMovimentacaoActive(
  pool: pg.Pool,
  id: string,
  active: boolean,
): Promise<MercadoMovimentacao | null> {
  const { rows } = await pool.query<MercadoRow>(
    `UPDATE mercado_movimentacoes
        SET active = $1, updated_at = now()
      WHERE id = $2
      RETURNING ${COLUMNS}`,
    [active, id],
  );
  return rows.length > 0 ? toMovimentacao(rows[0]) : null;
}
