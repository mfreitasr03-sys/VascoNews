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
// apurado: uma correção de resultado NÃO re-apura sozinha.
//
// CORREÇÃO DE RESULTADO (--force, follow-up da B4, decisão de
// Marlon, 2026-12-10; achado nº 1 da revisão de terceira via da
// PR #36): corrigir um resultado é ação ROTINEIRA de operador —
// o sync com --force sobrescreve o placar de um jogo finalizado —,
// mas até aqui a apuração não tinha como corrigir os pontos. Com
// `force: true`, a apuração RECALCULA os pontos a partir do
// resultado ATUAL do jogo: atualiza a linha de bolao_scoring e
// registra o ajuste em bolao_points_history como lançamento NOVO
// (adjustment_seq crescente, com os pontos NOVOS — totais, nunca
// negativos; o lançamento original nunca é reescrito; o mais
// recente por palpite é o vigente). A migration 015 criou o
// adjustment_seq e trocou a UNIQUE de bolao_points_history de
// (prediction_id) para (prediction_id, adjustment_seq) — sem ela
// o ajuste não caberia no schema. Sem --force, o comportamento
// não muda (already_scored). O filtro de pontualidade continua
// valendo na re-apuração: palpite tardio fica fora (skipped_late)
// e não tem os pontos corrigidos. Palpite cuja pontuação não
// mudou conta como already_scored (nada a corrigir, nenhum
// lançamento novo). O resumo marca forced: true e traz
// predictions_corrected e points_adjusted (soma dos deltas, pode
// ser negativa). O ranking lê bolao_scoring (uma linha por
// palpite, atualizada na correção), então não há dupla contagem.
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
// Gatilho (B5): o sync da FERJ apura automaticamente ao fim da
// rodada (ver src/bolao/sync-ferj.ts, fase 6): jogo finalizado com
// resultado é apurado ao ser registrado, e correção de resultado
// (sync com --force) re-apura com --force automaticamente. O CLI
// continua existindo para apuração manual. Apuração SÓ em edição
// 'open' ou 'closed' — a trava vive nos pontos de entrada (gatilho
// do sync e CLI, que recusam/pulam edição 'draft'); esta função é
// o motor de baixo nível e não trava por status (ver o comentário
// junto à checagem de 'finished' abaixo e docs/DECISOES.md, B5).
// O ranking (GET /bolao/ranking) lê bolao_scoring e pode ficar até
// 60 s desatualizado por causa do cache (mesmo TTL das demais
// listas públicas).

import type pg from 'pg';
import { withDeadlockRetry } from '../db-retry.js';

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
  forced: boolean;
  predictions_total: number;
  predictions_scored: number;
  predictions_skipped_late: number;
  predictions_already_scored: number;
  predictions_corrected: number;
  points_awarded: number;
  points_adjusted: number;
  scored_at: string;
}

export interface BolaoScoreEditionSummary {
  ok: boolean;
  edition_id: string;
  forced: boolean;
  matches_total: number;
  matches_scored: number;
  matches_skipped: number;
  predictions_scored: number;
  predictions_skipped_late: number;
  predictions_already_scored: number;
  predictions_corrected: number;
  points_awarded: number;
  points_adjusted: number;
  matches: BolaoScoreMatchSummary[];
}

// Apura UM jogo: pontua cada palpite do jogo a partir do resultado
// registrado. Só apura jogo 'finished' COM placar; qualquer outro
// estado devolve ok: false sem escrever nada. Uma transação por
// jogo: scoring + history + locked_at, ou nada. Com
// `options.force`, recalcula os pontos a partir do resultado ATUAL
// (correção de resultado — ver o cabeçalho); sem force, palpite já
// apurado conta como already_scored e nada muda.
export async function scoreBolaoMatch(
  pool: pg.Pool,
  matchId: string,
  now: Date = new Date(),
  options: { force?: boolean } = {},
): Promise<BolaoScoreMatchSummary> {
  // Retry de deadlock (40P01) / falha de serialização (40001): a
  // transação de apuração trava a linha do jogo e insere em
  // bolao_scoring/bolao_points_history (FKs para users/editions/
  // predictions); outra transação concorrente (sync corrigindo
  // resultado, limpeza, outra apuração) pode fechar um ciclo de
  // locks e o Postgres aborta uma das duas. A transação abortada
  // sofreu ROLLBACK inteiro, então repetir é seguro e idempotente.
  // Observado na suíte completa em paralelo (2026-12-11, teste (d)
  // do bolao-b4-followup); em produção a apuração roda no sync, onde
  // um deadlock sem retry perderia a rodada. O retry original
  // (PR #58: 3 tentativas, espera fixa) se esgotou sob carga
  // paralela extrema (auditoria da PR #60, teste (e) do
  // bolao-b4-followup) — agora usa o helper compartilhado
  // (src/db-retry.ts): mais tentativas, backoff exponencial com
  // jitter, para as vítimas não repetirem juntas na mesma ordem.
  return withDeadlockRetry(() => scoreBolaoMatchOnce(pool, matchId, now, options));
}

async function scoreBolaoMatchOnce(
  pool: pg.Pool,
  matchId: string,
  now: Date,
  options: { force?: boolean },
): Promise<BolaoScoreMatchSummary> {
  if (!UUID_RE.test(matchId)) {
    throw new Error('match_id invalido (UUID esperado)');
  }
  const force = options.force === true;
  const scoredAt = now.toISOString();
  const emptySummary = (
    base: Omit<
      BolaoScoreMatchSummary,
      | 'ok'
      | 'reason'
      | 'predictions_total'
      | 'predictions_scored'
      | 'predictions_skipped_late'
      | 'predictions_already_scored'
      | 'predictions_corrected'
      | 'points_awarded'
      | 'points_adjusted'
    >,
    reason: string,
  ): BolaoScoreMatchSummary => ({
    ...base,
    ok: false,
    reason,
    predictions_total: 0,
    predictions_scored: 0,
    predictions_skipped_late: 0,
    predictions_already_scored: 0,
    predictions_corrected: 0,
    points_awarded: 0,
    points_adjusted: 0,
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Achado nº 7 (revisão de terceira via da PR #36, fechado na
    // B5): o jogo é lido DENTRO da transação, com FOR UPDATE — a
    // leitura fora da transação permitia que o sync corrigisse o
    // resultado entre a leitura e o COMMIT e a apuração gravasse os
    // pontos do resultado antigo. O lock na linha do jogo também
    // fecha a corrida B3↔B4 (achado nº 4): o upsert do palpite
    // (POST /bolao/predictions) lê o jogo com o MESMO FOR UPDATE
    // dentro da sua transação — os dois caminhos se serializam por
    // jogo: ou o palpite entra antes e é apurado com o valor novo,
    // ou a apuração entra antes e o palpite é recusado (jogo
    // finalizado). FOR UPDATE OF m trava só a linha do jogo, não
    // a da edição (o JOIN só lê o status dela).
    const { rows: matchRows } = await client.query<BolaoScoreMatchRow>(
      `SELECT id, edition_id, status, home_score, away_score, kickoff_at
         FROM bolao_matches WHERE id = $1 FOR UPDATE`,
      [matchId],
    );
    const match = matchRows[0];
    if (!match) {
      await client.query('ROLLBACK');
      throw new Error('jogo nao encontrado');
    }
    const base: Omit<
      BolaoScoreMatchSummary,
      | 'ok'
      | 'reason'
      | 'predictions_total'
      | 'predictions_scored'
      | 'predictions_skipped_late'
      | 'predictions_already_scored'
      | 'predictions_corrected'
      | 'points_awarded'
      | 'points_adjusted'
    > = {
      match_id: match.id,
      edition_id: match.edition_id,
      result:
        match.home_score !== null && match.away_score !== null
          ? { home_score: match.home_score, away_score: match.away_score }
          : null,
      kickoff_null: match.kickoff_at === null,
      forced: force,
      scored_at: scoredAt,
    };
    // Apuração SÓ em edição 'open' ou 'closed' (B5): a trava vive
    // nos PONTOS DE ENTRADA — o gatilho do sync (que pula jogos de
    // edição 'draft') e o CLI (que recusa edição 'draft') — e NÃO
    // nesta função, que é o motor de baixo nível usado também
    // pelos testes. Motivo: a trava aqui obrigaria os testes de
    // apuração (B4/follow-up) a semear edições 'open', e uma edição
    // 'open' de outro arquivo em paralelo quebra o teste (i) da
    // B3 parte 2 ("sem edição open, a vigente é a draft mais
    // recente" — a vigente é global). Ver docs/DECISOES.md (B5).
    // Só jogo finalizado COM placar é apurável. Jogo agendado,
    // cancelado ou finalizado sem placar: nada é escrito.
    if (match.status !== 'finished' || match.home_score === null || match.away_score === null) {
      await client.query('ROLLBACK');
      return emptySummary(base, 'jogo sem resultado registrado');
    }
    const resultHome = match.home_score;
    const resultAway = match.away_score;
    const kickoffAt = match.kickoff_at === null ? null : new Date(match.kickoff_at);
    // locked_at do palpite: o kickoff quando conhecido; sem hora
    // conhecida, o instante da apuração (nunca se inventa hora).
    const lockedAt = kickoffAt ?? now;

    const { rows: predictions } = await client.query<BolaoScorePredictionRow>(
      `SELECT id, user_id, home_score, away_score, updated_at, locked_at
         FROM bolao_predictions WHERE match_id = $1 ORDER BY user_id ASC`,
      [match.id],
    );
    let scored = 0;
    let skippedLate = 0;
    let alreadyScored = 0;
    let corrected = 0;
    let pointsAwarded = 0;
    let pointsAdjusted = 0;
    for (const pred of predictions) {
      // Filtro de pontualidade: palpite editado depois do apito
      // fica fora da apuração. Com kickoff_at NULL o filtro não se
      // aplica (decisão documentada no cabeçalho). O filtro vale
      // também na re-apuração com --force: o tardio continua fora
      // e não tem os pontos corrigidos.
      if (kickoffAt !== null && new Date(pred.updated_at).getTime() >= kickoffAt.getTime()) {
        skippedLate += 1;
        await client.query(
          'UPDATE bolao_predictions SET locked_at = COALESCE(locked_at, $2) WHERE id = $1',
          [pred.id, lockedAt],
        );
        continue;
      }
      const points = computeBolaoPoints(pred.home_score, pred.away_score, resultHome, resultAway);
      if (force) {
        // Correção de resultado: recalcula a partir do resultado
        // ATUAL. A linha de scoring é lida com FOR UPDATE para
        // serializar duas correções simultâneas do mesmo palpite:
        // a segunda espera, relê os pontos já corrigidos e cai em
        // already_scored (sem violar a UNIQUE de history).
        const { rows: existingRows } = await client.query<{
          points_total: number;
          points_score: number;
          points_winner: number;
          points_scorer: number;
        }>(
          `SELECT points_total, points_score, points_winner, points_scorer
             FROM bolao_scoring WHERE prediction_id = $1 FOR UPDATE`,
          [pred.id],
        );
        const existing = existingRows[0] ?? null;
        if (existing) {
          if (
            existing.points_total === points.points_total &&
            existing.points_score === points.points_score &&
            existing.points_winner === points.points_winner &&
            existing.points_scorer === points.points_scorer
          ) {
            // Nada mudou: não há o que corrigir, nenhum lançamento
            // novo no histórico.
            alreadyScored += 1;
            await client.query(
              'UPDATE bolao_predictions SET locked_at = COALESCE(locked_at, $2) WHERE id = $1',
              [pred.id, lockedAt],
            );
            continue;
          }
          // Os pontos mudaram: atualiza o scoring (uma linha por
          // palpite — o ranking lê daqui) e registra o ajuste
          // como lançamento NOVO no histórico (adjustment_seq
          // crescente, com os pontos NOVOS). O lançamento
          // original nunca é reescrito.
          await client.query(
            `UPDATE bolao_scoring
                SET points_total = $2, points_score = $3,
                    points_winner = $4, points_scorer = $5, scored_at = $6
              WHERE prediction_id = $1`,
            [
              pred.id,
              points.points_total,
              points.points_score,
              points.points_winner,
              points.points_scorer,
              scoredAt,
            ],
          );
          const { rows: seqRows } = await client.query<{ max_seq: string | null }>(
            'SELECT MAX(adjustment_seq) AS max_seq FROM bolao_points_history WHERE prediction_id = $1',
            [pred.id],
          );
          const seq = (seqRows[0].max_seq === null ? -1 : Number(seqRows[0].max_seq)) + 1;
          await client.query(
            `INSERT INTO bolao_points_history
               (user_id, edition_id, match_id, prediction_id, adjustment_seq,
                points_total, points_score, points_winner, points_scorer, scored_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              pred.user_id,
              match.edition_id,
              match.id,
              pred.id,
              seq,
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
          corrected += 1;
          pointsAdjusted += points.points_total - existing.points_total;
          continue;
        }
        // Sem linha de apuração: cai no caminho normal (insert)
        // logo abaixo — um palpite sem scoring é apurado do zero,
        // com ou sem --force.
      }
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
           (user_id, edition_id, match_id, prediction_id, adjustment_seq,
            points_total, points_score, points_winner, points_scorer, scored_at)
         VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9)
         ON CONFLICT (prediction_id, adjustment_seq) DO NOTHING`,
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
      predictions_corrected: corrected,
      points_awarded: pointsAwarded,
      points_adjusted: pointsAdjusted,
    };
  } catch (err) {
    // ROLLBACK defensivo: se a transação já terminou (COMMIT ok e
    // erro depois dele, ou ROLLBACK já feito num retorno antecipado
    // que lançou), o ROLLBACK falha com "no transaction in progress"
    // — não pode mascarar o erro original.
    await client.query('ROLLBACK').catch(() => undefined);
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
  options: { force?: boolean } = {},
): Promise<BolaoScoreEditionSummary> {
  if (!UUID_RE.test(editionId)) {
    throw new Error('edition_id invalido (UUID esperado)');
  }
  const force = options.force === true;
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
  let predictionsCorrected = 0;
  let pointsAwarded = 0;
  let pointsAdjusted = 0;
  for (const m of matches) {
    const summary = await scoreBolaoMatch(pool, m.id, now, { force });
    summaries.push(summary);
    if (summary.ok) {
      scored += 1;
    } else {
      skipped += 1;
    }
    predictionsScored += summary.predictions_scored;
    predictionsSkippedLate += summary.predictions_skipped_late;
    predictionsAlreadyScored += summary.predictions_already_scored;
    predictionsCorrected += summary.predictions_corrected;
    pointsAwarded += summary.points_awarded;
    pointsAdjusted += summary.points_adjusted;
  }
  return {
    ok: true,
    edition_id: editionId,
    forced: force,
    matches_total: matches.length,
    matches_scored: scored,
    matches_skipped: skipped,
    predictions_scored: predictionsScored,
    predictions_skipped_late: predictionsSkippedLate,
    predictions_already_scored: predictionsAlreadyScored,
    predictions_corrected: predictionsCorrected,
    points_awarded: pointsAwarded,
    points_adjusted: pointsAdjusted,
    matches: summaries,
  };
}
