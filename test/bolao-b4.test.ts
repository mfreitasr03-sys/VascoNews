// bolao-b4.test.ts — apuração automática dos palpites (etapa B4).
// Teste de integração REAL contra o Postgres local (mesmo padrão
// de test/bolao-b3.test.ts). Se o banco não estiver acessível, o
// bloco é pulado com aviso.
//
// O que é pinado aqui (dados sintéticos — nenhum jogo do Carioca
// foi disputado ainda; estreia 13/01/2027; a validação real só vem
// após o 1º jogo):
//   (a) placar exato → 10 (score 10, winner 0, total 10) + linha em
//       bolao_scoring e em bolao_points_history + locked_at cheio;
//   (b) vencedor certo, placar errado → 3 (score 0, winner 3);
//   (c) vencedor errado → 0 (a linha de apuração existe, com 0);
//   (d) empate exato → 10; empate previsto com vitória no
//       resultado → 0; empate previsto com placar errado → 3;
//   (e) re-apuração do mesmo jogo NÃO duplica pontos nem histórico
//       (already_scored, contagens intactas, pontos intactos);
//   (f) palpite com updated_at DEPOIS do kickoff_at fica FORA da
//       apuração (skipped_late, sem linha de apuração) e o palpite
//       pontual do mesmo jogo é apurado normalmente;
//   (g) kickoff_at NULL → apurado normalmente, com kickoff_null:
//       true no resumo (decisão B4: sem hora conhecida o filtro não
//       se aplica — ver docs/DECISOES.md);
//   (h) jogo agendado (sem resultado) → ok: false, nada escrito;
//   (i) apuração por edição apura todos os finalizados, pula o
//       agendado e é idempotente na segunda rodada;
//   (j) CLI bolao:score --match apura um jogo (saída 0, JSON ok) e
//       --match com UUID inexistente sai 1.
//
// Sem autor do gol em lugar nenhum: nenhum teste usa
// scorer_player_id e points_scorer é sempre 0.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { scoreBolaoMatch, scoreBolaoEdition, computeBolaoPoints } from '../src/bolao/score.js';
import { openBolaoEdition, closeBolaoEdition } from '../src/bolao/editions.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres: <redacted>';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b4.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  const dir = path.resolve(process.cwd(), 'db', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    await applySqlWithRetry(pool, sql);
  }
}

async function applySqlWithRetry(pool: pg.Pool, sql: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await queryWithDeadlockRetry(pool, sql);
      return;
    } catch (err) {
      const msg = String(err);
      const code = (err as { code?: unknown } | null | undefined)?.code;
      const isRace =
        (msg.includes('pg_type_typname_nsp_index') || code === '40P01' || msg.includes('deadlock detected')) &&
        attempt < 2;
      if (!isRace) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
}

const EDITION_NAME = 'BOLAO-B4-TESTE Carioca';
const EDITION_SEASON = '2099';

// Retry de deadlock (40P01) nos inserts do seed: sob execução
// paralela da suite completa, outro arquivo pode travar as mesmas
// páginas de índice e o Postgres aborta uma das transações — o
// mesmo flake de paralelismo já documentado nas auditorias das
// PRs #32–#35 (o applySqlWithRetry acima cobre só o DDL das
// migrations). Produção não precisa disso: o CLI apura um jogo
// por vez, sequencialmente.
async function queryWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: unknown } | null | undefined)?.code;
      if (code !== '40P01' || attempt === 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw new Error('queryWithRetry: sem tentativas');
}

describe.skipIf(!dbAvailable)('bolão B4 — apuração (Postgres real)', () => {
  let pool: pg.Pool;
  let editionId = '';
  // m1 resultado 2x1, apito 2020; m2 resultado 1x1, apito 2020;
  // m3 resultado 1x0, apito 2020 (1 palpite pontual + 1 tardio);
  // m4 resultado 3x2, kickoff NULL; m5 resultado 2x0, apito 2020
  // (só apurado na apuração por edição); m6 agendado, sem resultado;
  // m7 resultado 1x0, apito 2020 (só apurado pelo CLI).
  const matchIds: Record<string, string> = {};
  const predIds: Record<string, string> = {};
  let userA = '';
  let userB = '';
  let userC = '';

  async function insertUser(email: string): Promise<string> {
    const { rows } = await queryWithRetry(() =>
      queryWithDeadlockRetry<{ id: string }>(pool, 'INSERT INTO users (email) VALUES ($1) RETURNING id', [email]),
    );
    return rows[0].id;
  }

  async function insertMatch(
    round: number,
    homeTeam: string,
    awayTeam: string,
    kickoffAt: string | null,
    extra: string = '',
    extraParams: unknown[] = [],
  ): Promise<string> {
    const { rows } = await queryWithRetry(() =>
      queryWithDeadlockRetry<{ id: string }>(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at ${extra})
         VALUES ($1, $2, $3, $4, $5 ${extraParams.map((_, i) => `, $${6 + i}`).join('')}) RETURNING id`,
        [editionId, round, homeTeam, awayTeam, kickoffAt, ...extraParams],
      ),
    );
    return rows[0].id;
  }

  async function insertPrediction(
    userId: string,
    matchId: string,
    homeScore: number,
    awayScore: number,
    updatedAt: string | null = null,
  ): Promise<string> {
    const { rows } = await queryWithRetry(() =>
      queryWithDeadlockRetry<{ id: string }>(pool,
        updatedAt === null
          ? `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
             VALUES ($1, $2, $3, $4) RETURNING id`
          : `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score, updated_at)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        updatedAt === null
          ? [userId, matchId, homeScore, awayScore]
          : [userId, matchId, homeScore, awayScore, updatedAt],
      ),
    );
    return rows[0].id;
  }

  async function countScoring(matchId: string): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM bolao_scoring s
        JOIN bolao_predictions p ON p.id = s.prediction_id
       WHERE p.match_id = $1`,
      [matchId],
    );
    return Number(rows[0].n);
  }

  async function countHistory(matchId: string): Promise<number> {
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM bolao_points_history WHERE match_id = $1',
      [matchId],
    );
    return Number(rows[0].n);
  }

  async function scoringOf(predictionId: string) {
    const { rows } = await queryWithDeadlockRetry<{
      points_total: number;
      points_score: number;
      points_winner: number;
      points_scorer: number;
    }>(pool, 'SELECT points_total, points_score, points_winner, points_scorer FROM bolao_scoring WHERE prediction_id = $1', [
      predictionId,
    ]);
    return rows[0] ?? null;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);

    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE (name, season) = ($1, $2)', [EDITION_NAME, EDITION_SEASON]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3)', [
      'bolao-b4-zeca@exemplo.local',
      'bolao-b4-beto@exemplo.local',
      'bolao-b4-rui@exemplo.local',
    ]);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;

    userA = await insertUser('bolao-b4-zeca@exemplo.local');
    userB = await insertUser('bolao-b4-beto@exemplo.local');
    userC = await insertUser('bolao-b4-rui@exemplo.local');

    matchIds.m1 = await insertMatch(1, 'Vasco', 'Madureira', '2020-01-13T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      2,
      1,
    ]);
    matchIds.m2 = await insertMatch(2, 'Vasco', 'Botafogo', '2020-01-20T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      1,
      1,
    ]);
    matchIds.m3 = await insertMatch(3, 'Vasco', 'Fluminense', '2020-01-24T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      1,
      0,
    ]);
    matchIds.m4 = await insertMatch(
      4,
      'Vasco',
      'Flamengo',
      null,
      ', kickoff_date, status, home_score, away_score',
      ['2020-02-06', 'finished', 3, 2],
    );
    matchIds.m5 = await insertMatch(5, 'Vasco', 'Portuguesa', '2020-01-31T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      2,
      0,
    ]);
    matchIds.m6 = await insertMatch(6, 'Vasco', 'Americano', '2099-02-06T19:00:00.000Z');
    matchIds.m7 = await insertMatch(7, 'Vasco', 'Boavista', '2020-02-09T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      1,
      0,
    ]);

    // m1 (2x1): A exato, B vencedor, C errado.
    predIds.m1a = await insertPrediction(userA, matchIds.m1, 2, 1, '2020-01-13T10:00:00.000Z');
    predIds.m1b = await insertPrediction(userB, matchIds.m1, 1, 0, '2020-01-13T10:00:00.000Z');
    predIds.m1c = await insertPrediction(userC, matchIds.m1, 0, 2, '2020-01-13T10:00:00.000Z');
    // m2 (1x1): A exato, B empate com placar errado, C vitória prevista.
    predIds.m2a = await insertPrediction(userA, matchIds.m2, 1, 1, '2020-01-20T10:00:00.000Z');
    predIds.m2b = await insertPrediction(userB, matchIds.m2, 0, 0, '2020-01-20T10:00:00.000Z');
    predIds.m2c = await insertPrediction(userC, matchIds.m2, 2, 0, '2020-01-20T10:00:00.000Z');
    // m3 (1x0): B pontual (10:00, antes do apito das 19:00); A
    // tardio (20:00, depois do apito).
    predIds.m3b = await insertPrediction(userB, matchIds.m3, 1, 0, '2020-01-24T10:00:00.000Z');
    predIds.m3a = await insertPrediction(userA, matchIds.m3, 1, 0, '2020-01-24T20:00:00.000Z');
    // m4 (3x2, kickoff NULL): A exato.
    predIds.m4a = await insertPrediction(userA, matchIds.m4, 3, 2, '2020-02-06T10:00:00.000Z');
    // m5 (2x0): A exato, B errado — só apurados na edição (i).
    predIds.m5a = await insertPrediction(userA, matchIds.m5, 2, 0, '2020-01-31T10:00:00.000Z');
    predIds.m5b = await insertPrediction(userB, matchIds.m5, 1, 1, '2020-01-31T10:00:00.000Z');
    // m7 (1x0): A exato — só apurado pelo CLI (j).
    predIds.m7a = await insertPrediction(userA, matchIds.m7, 1, 0, '2020-02-09T10:00:00.000Z');
  });

  afterAll(async () => {
    if (editionId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3)', [
      'bolao-b4-zeca@exemplo.local',
      'bolao-b4-beto@exemplo.local',
      'bolao-b4-rui@exemplo.local',
    ]);
    await pool.end();
  });

  it('(0) computeBolaoPoints puro: exato 10, vencedor 3, empate certo 3, errado 0', () => {
    expect(computeBolaoPoints(2, 1, 2, 1)).toEqual({ points_score: 10, points_winner: 0, points_scorer: 0, points_total: 10 });
    expect(computeBolaoPoints(1, 0, 2, 1)).toEqual({ points_score: 0, points_winner: 3, points_scorer: 0, points_total: 3 });
    expect(computeBolaoPoints(0, 0, 1, 1)).toEqual({ points_score: 0, points_winner: 3, points_scorer: 0, points_total: 3 });
    expect(computeBolaoPoints(0, 2, 2, 1)).toEqual({ points_score: 0, points_winner: 0, points_scorer: 0, points_total: 0 });
    expect(computeBolaoPoints(2, 0, 1, 1)).toEqual({ points_score: 0, points_winner: 0, points_scorer: 0, points_total: 0 });
  });

  it('(a) exato → 10 + scoring + history + locked_at', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m1);
    expect(summary.ok).toBe(true);
    expect(summary.result).toEqual({ home_score: 2, away_score: 1 });
    expect(summary.predictions_total).toBe(3);
    expect(summary.predictions_scored).toBe(3);
    expect(summary.predictions_skipped_late).toBe(0);
    expect(summary.points_awarded).toBe(13); // 10 + 3 + 0
    const scoring = await scoringOf(predIds.m1a);
    expect(scoring).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await countHistory(matchIds.m1)).toBe(3);
    const { rows } = await queryWithDeadlockRetry<{ locked_at: string | null }>(pool,
      'SELECT locked_at FROM bolao_predictions WHERE id = $1',
      [predIds.m1a],
    );
    expect(rows[0].locked_at).not.toBeNull();
  });

  it('(b) vencedor certo, placar errado → 3', async () => {
    const scoring = await scoringOf(predIds.m1b);
    expect(scoring).toEqual({ points_total: 3, points_score: 0, points_winner: 3, points_scorer: 0 });
  });

  it('(c) vencedor errado → 0, mas com linha de apuração', async () => {
    const scoring = await scoringOf(predIds.m1c);
    expect(scoring).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
  });

  it('(d) empate exato → 10; empate com placar errado → 3; vitória prevista → 0', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m2);
    expect(summary.ok).toBe(true);
    expect(summary.predictions_scored).toBe(3);
    expect(summary.points_awarded).toBe(13); // 10 + 3 + 0
    expect(await scoringOf(predIds.m2a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m2b)).toEqual({ points_total: 3, points_score: 0, points_winner: 3, points_scorer: 0 });
    expect(await scoringOf(predIds.m2c)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
  });

  it('(e) re-apuração do mesmo jogo não duplica nada', async () => {
    const beforeScoring = await countScoring(matchIds.m1);
    const beforeHistory = await countHistory(matchIds.m1);
    const summary = await scoreBolaoMatch(pool, matchIds.m1);
    expect(summary.ok).toBe(true);
    expect(summary.predictions_scored).toBe(0);
    expect(summary.predictions_already_scored).toBe(3);
    expect(summary.points_awarded).toBe(0);
    expect(await countScoring(matchIds.m1)).toBe(beforeScoring);
    expect(await countHistory(matchIds.m1)).toBe(beforeHistory);
    expect(await scoringOf(predIds.m1a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
  });

  it('(f) palpite tardio fica fora; o pontual do mesmo jogo é apurado', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m3);
    expect(summary.ok).toBe(true);
    expect(summary.predictions_total).toBe(2);
    expect(summary.predictions_scored).toBe(1);
    expect(summary.predictions_skipped_late).toBe(1);
    expect(await scoringOf(predIds.m3b)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m3a)).toBeNull();
    expect(await countHistory(matchIds.m3)).toBe(1);
    // O tardio fica fora da apuração, mas o palpite é travado
    // (locked_at = kickoff) — o jogo acabou e nada mais muda nele.
    const { rows } = await queryWithDeadlockRetry<{ locked_at: string | null }>(pool,
      'SELECT locked_at FROM bolao_predictions WHERE id = $1',
      [predIds.m3a],
    );
    expect(rows[0].locked_at).not.toBeNull();
  });

  it('(g) kickoff_at NULL → apurado normalmente, com kickoff_null: true', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m4);
    expect(summary.ok).toBe(true);
    expect(summary.kickoff_null).toBe(true);
    expect(summary.predictions_scored).toBe(1);
    expect(await scoringOf(predIds.m4a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
  });

  it('(h) jogo agendado → ok: false, nada escrito', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m6);
    expect(summary.ok).toBe(false);
    expect(summary.reason).toBe('jogo sem resultado registrado');
    expect(summary.predictions_scored).toBe(0);
    expect(await countScoring(matchIds.m6)).toBe(0);
    expect(await countHistory(matchIds.m6)).toBe(0);
  });

  it('(i) apuração por edição: apura os finalizados, pula o agendado, idempotente', async () => {
    const first = await scoreBolaoEdition(pool, editionId);
    expect(first.ok).toBe(true);
    expect(first.matches_total).toBe(6); // m1–m5 + m7 finalizados; m6 agendado fora
    expect(first.matches_scored).toBe(6);
    expect(first.matches_skipped).toBe(0);
    // Só m5 e m7 ainda não estavam apurados: 2 + 1 palpites.
    expect(first.predictions_scored).toBe(3);
    expect(first.predictions_already_scored).toBe(8); // m1:3, m2:3, m3:1, m4:1
    expect(first.predictions_skipped_late).toBe(1); // o tardio de m3, de novo fora
    expect(first.points_awarded).toBe(20); // m5: 10+0, m7: 10
    expect(await scoringOf(predIds.m5a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m5b)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });

    const second = await scoreBolaoEdition(pool, editionId);
    expect(second.predictions_scored).toBe(0);
    expect(second.predictions_already_scored).toBe(11);
    expect(second.predictions_skipped_late).toBe(1);
    expect(second.points_awarded).toBe(0);
    expect(await countHistory(matchIds.m5)).toBe(2);
  });

  it('(j) CLI bolao:score --match apura e --match inexistente sai 1', { timeout: 60000 }, async () => {
    // B5: o CLI só apura edição 'open' ou 'closed' — abre a
    // edição (draft até aqui) e fecha ao fim, para não deixar uma
    // edição 'open' viva no banco compartilhado (o teste (i) da B3
    // parte 2 assume que não há outra edição aberta). A abertura
    // pode recusar com 'outra edicao ja esta aberta' se outro
    // arquivo em paralelo tem a sua aberta (a B5 abre as suas) —
    // espera até a vez.
    let opened: Awaited<ReturnType<typeof openBolaoEdition>> | null = null;
    for (let attempt = 0; attempt < 120; attempt++) {
      const r = await openBolaoEdition(pool, editionId);
      if (r.ok) {
        opened = r;
        break;
      }
      if (r.error !== 'outra edicao ja esta aberta') {
        throw new Error(`abertura recusada: ${r.error}`);
      }
      if (attempt === 119) throw new Error('outra edicao segue aberta apos 30 s');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(opened?.ok).toBe(true);
    try {
      // m7 já foi apurado na edição (i): o CLI prova a idempotência
      // por fora do processo (already_scored = 1, scored = 0).
      const out = execFileSync(
        'npx',
        ['tsx', 'src/bolao/score-cli.ts', '--match', matchIds.m7],
        { env: { ...process.env, DATABASE_URL }, timeout: 60000, encoding: 'utf8' },
      );
      const summary = JSON.parse(out) as Record<string, unknown>;
      expect(summary.ok).toBe(true);
      expect(summary.match_id).toBe(matchIds.m7);
      expect(summary.predictions_scored).toBe(0);
      expect(summary.predictions_already_scored).toBe(1);

      expect(() =>
        execFileSync('npx', ['tsx', 'src/bolao/score-cli.ts', '--match', randomUUID()], {
          env: { ...process.env, DATABASE_URL },
          timeout: 60000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      ).toThrow();
    } finally {
      const closed = await closeBolaoEdition(pool, editionId);
      expect(closed.ok).toBe(true);
    }
  });
});
