// bolao/editions.ts — abertura e fechamento de edições do Bolão
// (etapa B5, operação).
//
// Transições (cadeia ESTRITA — não há pulo de fase nem reabertura):
//   draft  → open   (abrir: a edição passa a valer ponto)
//   open   → closed (fechar: campeonato encerrado, pódio definido)
// Qualquer outra transição é recusada (409 no endpoint admin):
// fechar 'draft' (abra antes), abrir 'closed', abrir/fechar algo
// já no estado pedido.
//
// Regras que estas transições sustentam (ver docs/DECISOES.md, B5):
//   - SÓ UMA edição 'open' por vez: abrir uma edição enquanto
//     outra está aberta é recusado — a edição vigente
//     (is_current, GET /bolao/editions) ficaria ambígua.
//   - Edição 'closed' não aceita palpite novo (POST
//     /bolao/predictions devolve 409). Edição 'draft' ACEITA
//     palpite (decisão B5): o Carioca 2027 nasce 'draft' no sync e
//     os palpites são colhidos antes da abertura; a abertura é o
//     marco operacional de que a edição vale ponto.
//   - Apuração SÓ em edição 'open' ou 'closed'
//     (src/bolao/score.ts): jogo de edição 'draft' não apura.
//   - Fechar NÃO apaga nada: palpites, apuração e histórico ficam
//     — o ranking continua consultável e a apuração manual (CLI)
//     continua possível numa edição fechada.
//
// Concorrência: as duas aberturas simultâneas de edições diferentes
// passariam na checagem "outra aberta?" se cada uma visse o banco
// antes da outra escrever — por isso a transação trava a TABELA
// (LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE): é ação de operador,
// rara, e o lock dura milissegundos. Sem advisory lock de sessão
// (inseguro no pooler em modo transação — ver o comentário da trava
// de ingestão em src/server.ts).

import type pg from 'pg';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BolaoEditionStatus = 'draft' | 'open' | 'closed';

export interface BolaoEditionTransition {
  ok: boolean;
  edition_id: string | null;
  name: string | null;
  season: string | null;
  status: BolaoEditionStatus | null;
  previous_status: BolaoEditionStatus | null;
  /** Motivo da recusa (ok: false) — null quando ok. */
  error: string | null;
}

interface BolaoEditionRow {
  id: string;
  name: string;
  season: string;
  status: BolaoEditionStatus;
}

function notFound(editionId: string): BolaoEditionTransition {
  return {
    ok: false,
    edition_id: editionId,
    name: null,
    season: null,
    status: null,
    previous_status: null,
    error: 'edicao nao encontrada',
  };
}

function refused(
  row: BolaoEditionRow,
  error: string,
): BolaoEditionTransition {
  return {
    ok: false,
    edition_id: row.id,
    name: row.name,
    season: row.season,
    status: row.status,
    previous_status: row.status,
    error,
  };
}

function done(row: BolaoEditionRow, previous: BolaoEditionStatus): BolaoEditionTransition {
  return {
    ok: true,
    edition_id: row.id,
    name: row.name,
    season: row.season,
    status: row.status,
    previous_status: previous,
    error: null,
  };
}

// Abre uma edição 'draft'. Recusa: inexistente, já 'open', já
// 'closed' (sem reabertura) ou outra edição já 'open'.
export async function openBolaoEdition(
  pool: pg.Pool,
  editionId: string,
): Promise<BolaoEditionTransition> {
  if (!UUID_RE.test(editionId)) {
    throw new Error('edition_id invalido (UUID esperado)');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE bolao_editions IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query<BolaoEditionRow>(
      'SELECT id, name, season, status FROM bolao_editions WHERE id = $1 FOR UPDATE',
      [editionId],
    );
    const row = rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return notFound(editionId);
    }
    if (row.status === 'open') {
      await client.query('ROLLBACK');
      return refused(row, 'edicao ja aberta');
    }
    if (row.status === 'closed') {
      await client.query('ROLLBACK');
      return refused(row, 'edicao encerrada nao pode ser reaberta');
    }
    const { rows: openRows } = await client.query<{ id: string }>(
      "SELECT id FROM bolao_editions WHERE status = 'open' AND id <> $1",
      [editionId],
    );
    if (openRows.length > 0) {
      await client.query('ROLLBACK');
      return refused(row, 'outra edicao ja esta aberta');
    }
    const updated = await client.query<BolaoEditionRow>(
      "UPDATE bolao_editions SET status = 'open' WHERE id = $1 RETURNING id, name, season, status",
      [editionId],
    );
    await client.query('COMMIT');
    return done(updated.rows[0], 'draft');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Fecha uma edição 'open'. Recusa: inexistente, 'draft' (abra
// antes de fechar) ou já 'closed'.
export async function closeBolaoEdition(
  pool: pg.Pool,
  editionId: string,
): Promise<BolaoEditionTransition> {
  if (!UUID_RE.test(editionId)) {
    throw new Error('edition_id invalido (UUID esperado)');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE bolao_editions IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query<BolaoEditionRow>(
      'SELECT id, name, season, status FROM bolao_editions WHERE id = $1 FOR UPDATE',
      [editionId],
    );
    const row = rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return notFound(editionId);
    }
    if (row.status === 'draft') {
      await client.query('ROLLBACK');
      return refused(row, 'edicao em preparacao: abra antes de fechar');
    }
    if (row.status === 'closed') {
      await client.query('ROLLBACK');
      return refused(row, 'edicao ja encerrada');
    }
    const updated = await client.query<BolaoEditionRow>(
      "UPDATE bolao_editions SET status = 'closed' WHERE id = $1 RETURNING id, name, season, status",
      [editionId],
    );
    await client.query('COMMIT');
    return done(updated.rows[0], 'open');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
