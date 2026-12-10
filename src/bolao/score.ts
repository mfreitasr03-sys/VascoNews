// bolao/score.ts — apuração automática dos palpites (etapa B4).
//
// Regras de pontuação (D3, sem artilheiro — retirado por decisão de
// Marlon, 2026-12-09 ~21:41 -03):
//   placar exato           → points_score  = 10, points_winner = 0
//   vencedor certo, placar errado → points_score = 0, points_winner = 3
//   resto                  → 0 e 0
// points_scorer é SEMPRE 0 (não há bônus de artilheiro) e
// points_total = points_score + points_winner + points_scorer
// (o CHECK do schema da B0 garante a soma).
//
// O que a apuração escreve, sempre na MESMA transação por jogo:
//   bolao_scoring (uma linha por palpite, prediction_id UNIQUE) e
//   bolao_points_history (append-only, prediction_id UNIQUE) e
//   locked_at do palpite (a B3 deixou NULL e documentou que a B4 o
//   preencheria ao apurar — ver docs/DECISOES.md).
//
// Idempotência: re-apurar o mesmo jogo NÃO duplica pontos nem
// histórico — o palpite já apurado é detectado pela linha existente
// em bolao_scoring (ON CONFLICT DO NOTHING) e contado como
// already_scored. O resultado é tratado como final depois de
// apurado: uma correção de resultado NÃO re-apura sozinha (seria
// preciso intervenção manual — decisão de operação/B5).
//
// Filtro de pontualidade: só é apurado o palpite com updated_at
// ANTERIOR ao kickoff_at. Um palpite editado depois do apito fica
// fora da apuração (skipped_late) — ele existe no banco, mas não
// pontua. A B3 já bloqueia edição pós-apito quando o kickoff é
// conhecido, então o palpite tardio só existe se o kickoff_at foi
// preenchido depois da edição (ou por escrita direta no banco).
//
// DECISÃO (kickoff_at NULL): quando o kickoff_at ainda é NULL no
// momento da apuração, o filtro por horário NÃO se aplica — o
// palpite é apurado normalmente e o resumo marca kickoff_null:
// true. Não se inventa hora. O risco residual é um palpite criado
// depois do apito real mas antes do sync marcar o jogo como
// finished (a B3 só bloqueia criação em jogo finished) — janela de
// horas, mitigada pelo sync diário, que preenche o kickoff_at em
// janeiro, antes do campeonato. Na prática o kickoff_at já estará
// preenchido quando o jogo for apurado: a FERJ publica a tabela
// detalhada em janeiro/2027 e o sync a preenche (B2.1).
//
// Gatilho: esta PR NÃO liga a apuração automática dentro do sync.
// A apuração é função + CLI (`bolao:score`, por jogo e/ou por
// edição). O gatilho — CLI manual, endpoint admin ou automático
// após o sync — é decisão de operação/B5 (ver docs/DECISOES.md).
// O ranking (GET /bolao/ranking) lê bolao_scoring e pode ficar até
// 60 s desatualizado por causa do cache (mesmo TTL das demais
// listas públicas).

import type pg from 'pg';

export const BOLAO_POINTS_EXACT = 10;
export const BOLAO_POINTS_WINNER = 3;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BolaoScorePoints {
  points_score: number;
  points_winner: number;
  points_scorer: number;
  points_total: number;
}

// Sinal do resultado: 1 mandante venceu, -1 visitante venceu,
// 0 empate. O "vencedor certo" inclui o empate certo (0 = 0).
function resultSign(home: number, away: number): number {
  if (home > away) return 1;
  if (home < away) return -1;
  return 0;
}

// Pontuação pura (sem banco): facilita o teste e o reuso. Sem
// artilheiro: points_scorer é sempre 0.
export function computeBolaoPoints(
  predHome: number,
  predAway: number,
  resultHome: number,
  resultAway: number,
): BolaoScorePoints {
  if (predHome === resultHome && predAway === resultAway) {
    return { points_score: BOLAO_POINTS_EXACT, points_winner: 0, points_scorer: 0, points_total: BOLAO_POINTS_EXACT };
  }
  if (resultSign(predHome, predAway) === resultSign(resultHome, resultAway)) {
    return { points_score: 0, points_winner: BOLAO_POINTS_WINNER, points_scorer: 0, points_total: BOLAO_POINTS_WINNER };
  }
  return { points_score: 0, points_winner: 0, points_scorer: 0, points_total: 0 };
}

interface BolaoScoreMatchRow {
  id: string;
  edition_id: string;
  status: string;
  home_score: number | null;
  away_score: number | null;
  kickoff_at: string | Date | null;
}

interface BolaoScorePredictionRow {
  id: string;
  user_id: string;
  home_score: number;
  away_score: number;
  updated_at: string | Date;
  locked_at: string | Date | null;
}

export interface BolaoScoreMatchSummary {
  ok: boolean;
  match_id: string;
  edition_id: string | null;
  result: { home_score: number; away_score: number } | null;
  reason: string | null;
  kickoff_null: boolean;
  predictions_total: number;
  predictions_scored: number;
  predictions_skipped_late: number;
  predictions_already_scored: number;
  points_awarded: number;
  scored_at: string;
}

export interface BolaoScoreEditionSummary {
  ok: boolean;
  edition_id: string;
  matches_total: number;
  matches_scored: number;
  matches_skipped: number;
  predictions_scored: number;
  predictions_skipped_late: number;
  predictions_already_scored: number;
  points_awarded: number;
  matches: BolaoScoreMatchSummary[];
}

// Apura UM jogo: pontua cada palpite do jogo a partir do resultado
// registrado. Só apura jogo 'finished' COM placar; qualquer outro
// estado devolve ok: false sem escrever nada. Uma transação por
// jogo: scoring + history + locked_at, ou nada.
export async function scoreBolaoMatch(
  pool: pg.Pool,
  matchId: string,
  now: Date = new Date(),
): Promise<BolaoScoreMatchSummary> {
  if (!UUID_RE.test(matchId)) {
    throw new Error('match_id invalido (UUID esperado)');
  }
  const scoredAt = now.toISOString();
  const { rows: matchRows } = await pool.query<BolaoScoreMatchRow>(
    `SELECT id, edition_id, status, home_score, away_score, kickoff_at
       FROM bolao_matches WHERE id = $1`,
    [matchId],
  );
  const match = matchRows[0];
  if (!match) {
    throw new Error('jogo nao encontrado');
  }
  const base: Omit<BolaoScoreMatchSummary, 'ok' | 'reason' | 'predictions_total' | 'predictions_scored' | 'predictions_skipped_late' | 'predictions_already_scored' | 'points_awarded'> = {
    match_id: match.id,
    edition_id: match.edition_id,
    result:
      match.home_score !== null && match.away_score !== null
        ? { home_score: match.home_score, away_score: match.away_score }
        : null,
    kickoff_null: match.kickoff_at === null,
    scored_at: scoredAt,
  };
  // Só jogo finalizado COM placar é apurável. Jogo agendado,
  // cancelado ou finalizado sem placar: nada é escrito.
  if (match.status !== 'finished' || match.home_score === null || match.away_score === null) {
    return {
      ...base,
      ok: false,
      reason: 'jogo sem resultado registrado',
      predictions_total: 0,
      predictions_scored: 0,
      predictions_skipped_late: 0,
      predictions_already_scored: 0,
      points_awarded: 0,
    };
  }
  const resultHome = match.home_score;
  const resultAway = match.away_score;
  const kickoffAt = match.kickoff_at === null ? null : new Date(match.kickoff_at);
  // locked_at do palpite: o kickoff quando conhecido; sem hora
  // conhecida, o instante da apuração (nunca se inventa hora).
  const lockedAt = kickoffAt ?? now;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: predictions } = await client.query<BolaoScorePredictionRow>(
      `SELECT id, user_id, home_score, away_score, updated_at, locked_at
         FROM bolao_predictions WHERE match_id = $1 ORDER BY user_id ASC`,
      [match.id],
    );
    let scored = 0;
    let skippedLate = 0;
    let alreadyScored = 0;
    let pointsAwarded = 0;
    for (const pred of predictions) {
      // Filtro de pontualidade: palpite editado depois do apito
      // fica fora da apuração. Com kickoff_at NULL o filtro não se
      // aplica (decisão documentada no cabeçalho).
      if (kickoffAt !== null && new Date(pred.updated_at).getTime() >= kickoffAt.getTime()) {
        skippedLate += 1;
        await client.query(
          'UPDATE bolao_predictions SET locked_at = COALESCE(locked_at, $2) WHERE id = $1',
          [pred.id, lockedAt],
        );
        continue;
      }
      const points = computeBolaoPoints(pred.home_score, pred.away_score, resultHome, resultAway);
      const { rows: scoringRows } = await client.query<{ id: string }>(
        `INSERT INTO bolao_scoring
           (prediction_id, points_total, points_score, points_winner, points_scorer, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (prediction_id) DO NOTHING RETURNING id`,
        [pred.id, points.points_total, points.points_score, points.points_winner, points.points_scorer, scoredAt],
      );
      if (scoringRows.length === 0) {
        // Já apurado numa rodada anterior: idempotência — não
        // duplica pontos nem histórico.
        alreadyScored += 1;
        await client.query(
          'UPDATE bolao_predictions SET locked_at = COALESCE(locked_at, $2) WHERE id = $1',
          [pred.id, lockedAt],
        );
        continue;
      }
      await client.query(
        `INSERT INTO bolao_points_history
           (user_id, edition_id, match_id, prediction_id,
            points_total, points_score, points_winner, points_scorer, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (prediction_id) DO NOTHING`,
        [
          pred.user_id,
          match.edition_id,
          match.id,
          pred.id,
          points.points_total,
          points.points_score,
          points.points_winner,
          points.points_scorer,
          scoredAt,
        ],
      );
      await client.query(
        'UPDATE bolao_predictions SET locked_at = COALESCE(locked_at, $2) WHERE id = $1',
        [pred.id, lockedAt],
      );
      scored += 1;
      pointsAwarded += points.points_total;
    }
    await client.query('COMMIT');
    return {
      ...base,
      ok: true,
      reason: null,
      predictions_total: predictions.length,
      predictions_scored: scored,
      predictions_skipped_late: skippedLate,
      predictions_already_scored: alreadyScored,
      points_awarded: pointsAwarded,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Apura TODOS os jogos finalizados com resultado de uma edição.
// Jogos agendados/cancelados não entram na conta (nem em
// matches_total): a apuração só olha jogos 'finished'. Um jogo
// 'finished' sem placar (não deveria existir — o CHECK do schema
// exige os dois lados juntos) conta como skipped, sem escrita.
export async function scoreBolaoEdition(
  pool: pg.Pool,
  editionId: string,
  now: Date = new Date(),
): Promise<BolaoScoreEditionSummary> {
  if (!UUID_RE.test(editionId)) {
    throw new Error('edition_id invalido (UUID esperado)');
  }
  const { rows: editionRows } = await pool.query<{ id: string }>(
    'SELECT id FROM bolao_editions WHERE id = $1',
    [editionId],
  );
  if (editionRows.length === 0) {
    throw new Error('edicao nao encontrada');
  }
  const { rows: matches } = await pool.query<{ id: string }>(
    `SELECT id FROM bolao_matches
      WHERE edition_id = $1 AND status = 'finished'
      ORDER BY kickoff_at ASC NULLS LAST, kickoff_date ASC NULLS LAST,
               round ASC, id ASC`,
    [editionId],
  );
  const summaries: BolaoScoreMatchSummary[] = [];
  let scored = 0;
  let skipped = 0;
  let predictionsScored = 0;
  let predictionsSkippedLate = 0;
  let predictionsAlreadyScored = 0;
  let pointsAwarded = 0;
  for (const m of matches) {
    const summary = await scoreBolaoMatch(pool, m.id, now);
    summaries.push(summary);
    if (summary.ok) {
      scored += 1;
    } else {
      skipped += 1;
    }
    predictionsScored += summary.predictions_scored;
    predictionsSkippedLate += summary.predictions_skipped_late;
    predictionsAlreadyScored += summary.predictions_already_scored;
    pointsAwarded += summary.points_awarded;
  }
  return {
    ok: true,
    edition_id: editionId,
    matches_total: matches.length,
    matches_scored: scored,
    matches_skipped: skipped,
    predictions_scored: predictionsScored,
    predictions_skipped_late: predictionsSkippedLate,
    predictions_already_scored: predictionsAlreadyScored,
    points_awarded: pointsAwarded,
    matches: summaries,
  };
}
