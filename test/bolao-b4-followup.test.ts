// bolao-b4-followup.test.ts — correção de resultado (--force) na
// apuração (follow-up da B4) + limpeza de docs (migration 011 e
// cabeçalho do CLI). Teste de integração REAL contra o Postgres
// local (mesmo padrão de test/bolao-b4.test.ts). Se o banco não
// estiver acessível, o bloco é pulado com aviso.
//
// O que é pinado aqui (dados sintéticos — nenhum jogo do Carioca
// foi disputado ainda; estreia 13/01/2027; a validação real só vem
// após o 1º jogo):
//   (a) caso do auditor (revisão de terceira via da PR #36): jogo
//       apurado 2x1 (16 pts: A 10 + B 3 + C 0 + D 3), placar
//       corrigido para 0x3. Re-apuração SEM --force não muda nada
//       (already_scored, 16 pts, sem lançamento novo). Re-apuração
//       COM --force resulta em 3 pts (A 0, B 0, C 3, D 0),
//       corrected = 4, points_adjusted = -13, e o histórico ganha
//       4 lançamentos novos (adjustment_seq 1) com os pontos novos
//       — os 4 lançamentos originais ficam intactos;
//   (b) --force sem mudanças: already_scored, corrected = 0,
//       nenhum lançamento novo no histórico;
//   (c) filtro de pontualidade vale na re-apuração: o tardio
//       continua fora (sem scoring, sem histórico) e o pontual do
//       mesmo jogo é corrigido;
//   (d) kickoff_at NULL + --force: apurado e corrigido
//       normalmente, com kickoff_null: true;
//   (e) CLI: --match --force corrige; --match sem --force depois
//       da correção não muda nada; --edition --force agrega os
//       corrigidos da edição;
//   (f) jogo sem resultado + --force → ok: false, nada escrito.
//
// Sem autor do gol em lugar nenhum: nenhum teste usa
// scorer_player_id e points_scorer é sempre 0.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { execFileSync } from 'node:child_process';
import { scoreBolaoMatch, scoreBolaoEdition } from '../src/bolao/score.js';
import { openBolaoEdition, closeBolaoEdition } from '../src/bolao/editions.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres: <redacted>';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b4-followup.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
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

const EDITION_NAME = 'BOLAO-B4F-TESTE Carioca';
const EDITION_SEASON = '2099';

// Retry de deadlock (40P01) nos inserts do seed: mesmo padrão de
// test/bolao-b4.test.ts (flake de paralelismo já documentado nas
// auditorias das PRs #32–#36).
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

describe.skipIf(!dbAvailable)('bolão B4 follow-up — correção --force (Postgres real)', () => {
  let pool: pg.Pool;
  let editionId = '';
  // m1 resultado 2x1 (corrigido para 0x3 em (a)), apito 2020;
  // m2 resultado 1x0 (corrigido para 0x1 em (c)), apito 2020
  // (1 palpite pontual + 1 tardio); m3 resultado 3x2 (corrigido
  // para 2x2 em (d)), kickoff NULL; m4 resultado 1x0 (corrigido
  // para 0x1 em (e)), apito 2020 (só apurado pelo CLI); m5
  // resultado 2x0 (corrigido para 1x1 em (e)), apito 2020 (só
  // corrigido pelo CLI --edition); m6 agendado, sem resultado.
  const matchIds: Record<string, string> = {};
  const predIds: Record<string, string> = {};
  let userA = '';
  let userB = '';
  let userC = '';
  let userD = '';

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
    updatedAt: string,
  ): Promise<string> {
    const { rows } = await queryWithRetry(() =>
      queryWithDeadlockRetry<{ id: string }>(pool,
        `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score, updated_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [userId, matchId, homeScore, awayScore, updatedAt],
      ),
    );
    return rows[0].id;
  }

  async function correctResult(matchId: string, homeScore: number, awayScore: number): Promise<void> {
    await queryWithRetry(() =>
      queryWithDeadlockRetry(pool, 'UPDATE bolao_matches SET home_score = $2, away_score = $3 WHERE id = $1', [
        matchId,
        homeScore,
        awayScore,
      ]),
    );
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

  async function historyOf(matchId: string) {
    const { rows } = await queryWithDeadlockRetry<{
      id: string;
      prediction_id: string;
      adjustment_seq: number;
      points_total: number;
      points_score: number;
      points_winner: number;
      scored_at: string;
    }>(pool,
      `SELECT id, prediction_id, adjustment_seq, points_total, points_score, points_winner, scored_at
         FROM bolao_points_history WHERE match_id = $1
        ORDER BY adjustment_seq ASC, prediction_id ASC`,
      [matchId],
    );
    return rows;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);

    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE (name, season) = ($1, $2)', [EDITION_NAME, EDITION_SEASON]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3, $4)', [
      'bolao-b4f-zeca@exemplo.local',
      'bolao-b4f-beto@exemplo.local',
      'bolao-b4f-rui@exemplo.local',
      'bolao-b4f-duca@exemplo.local',
    ]);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;

    userA = await insertUser('bolao-b4f-zeca@exemplo.local');
    userB = await insertUser('bolao-b4f-beto@exemplo.local');
    userC = await insertUser('bolao-b4f-rui@exemplo.local');
    userD = await insertUser('bolao-b4f-duca@exemplo.local');

    matchIds.m1 = await insertMatch(1, 'Vasco', 'Madureira', '2020-01-13T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      2,
      1,
    ]);
    matchIds.m2 = await insertMatch(2, 'Vasco', 'Fluminense', '2020-01-24T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      1,
      0,
    ]);
    matchIds.m3 = await insertMatch(
      3,
      'Vasco',
      'Flamengo',
      null,
      ', kickoff_date, status, home_score, away_score',
      ['2020-02-06', 'finished', 3, 2],
    );
    matchIds.m4 = await insertMatch(4, 'Vasco', 'Boavista', '2020-02-09T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      1,
      0,
    ]);
    matchIds.m5 = await insertMatch(5, 'Vasco', 'Portuguesa', '2020-01-31T19:00:00.000Z', ', status, home_score, away_score', [
      'finished',
      2,
      0,
    ]);
    matchIds.m6 = await insertMatch(6, 'Vasco', 'Americano', '2099-02-06T19:00:00.000Z');

    // m1 (2x1): A exato (10), B vencedor (3), C errado (0),
    // D vencedor (3) — total 16, o caso do auditor.
    predIds.m1a = await insertPrediction(userA, matchIds.m1, 2, 1, '2020-01-13T10:00:00.000Z');
    predIds.m1b = await insertPrediction(userB, matchIds.m1, 1, 0, '2020-01-13T10:00:00.000Z');
    predIds.m1c = await insertPrediction(userC, matchIds.m1, 0, 2, '2020-01-13T10:00:00.000Z');
    predIds.m1d = await insertPrediction(userD, matchIds.m1, 2, 0, '2020-01-13T10:00:00.000Z');
    // m2 (1x0): B pontual (10:00); A tardio (20:00, depois do apito).
    predIds.m2b = await insertPrediction(userB, matchIds.m2, 1, 0, '2020-01-24T10:00:00.000Z');
    predIds.m2a = await insertPrediction(userA, matchIds.m2, 1, 0, '2020-01-24T20:00:00.000Z');
    // m3 (3x2, kickoff NULL): A exato.
    predIds.m3a = await insertPrediction(userA, matchIds.m3, 3, 2, '2020-02-06T10:00:00.000Z');
    // m4 (1x0): A exato — só apurado/corrigido pelo CLI (e).
    predIds.m4a = await insertPrediction(userA, matchIds.m4, 1, 0, '2020-02-09T10:00:00.000Z');
    // m5 (2x0): A exato — só corrigido pelo CLI --edition (e).
    predIds.m5a = await insertPrediction(userA, matchIds.m5, 2, 0, '2020-01-31T10:00:00.000Z');
  });

  afterAll(async () => {
    if (editionId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3, $4)', [
      'bolao-b4f-zeca@exemplo.local',
      'bolao-b4f-beto@exemplo.local',
      'bolao-b4f-rui@exemplo.local',
      'bolao-b4f-duca@exemplo.local',
    ]);
    await pool.end();
  });

  function runCli(args: string[]): string {
    return execFileSync('npx', ['tsx', 'src/bolao/score-cli.ts', ...args], {
      env: { ...process.env, DATABASE_URL },
      timeout: 60000,
      encoding: 'utf8',
    });
  }

  it('(a) caso do auditor: 2x1 (16 pts) → corrigido para 0x3 (3 pts), com e sem --force', async () => {
    const first = await scoreBolaoMatch(pool, matchIds.m1);
    expect(first.ok).toBe(true);
    expect(first.forced).toBe(false);
    expect(first.predictions_scored).toBe(4);
    expect(first.points_awarded).toBe(16); // 10 + 3 + 0 + 3
    expect(await scoringOf(predIds.m1a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m1b)).toEqual({ points_total: 3, points_score: 0, points_winner: 3, points_scorer: 0 });
    expect(await scoringOf(predIds.m1c)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m1d)).toEqual({ points_total: 3, points_score: 0, points_winner: 3, points_scorer: 0 });
    expect(await countHistory(matchIds.m1)).toBe(4);
    const originalHistory = await historyOf(matchIds.m1);
    expect(originalHistory.map((h) => h.adjustment_seq)).toEqual([0, 0, 0, 0]);

    // Placar corrigido para 0x3. Sem --force, nada muda: é o bug
    // que o auditor provou (os 16 pts ficavam).
    await correctResult(matchIds.m1, 0, 3);
    const noForce = await scoreBolaoMatch(pool, matchIds.m1);
    expect(noForce.ok).toBe(true);
    expect(noForce.forced).toBe(false);
    expect(noForce.predictions_scored).toBe(0);
    expect(noForce.predictions_already_scored).toBe(4);
    expect(noForce.predictions_corrected).toBe(0);
    expect(noForce.points_awarded).toBe(0);
    expect(await scoringOf(predIds.m1a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await countHistory(matchIds.m1)).toBe(4);

    // Com --force, recalcula a partir do resultado ATUAL: A 0,
    // B 0, C 3, D 0 — total 3, delta -13.
    const forced = await scoreBolaoMatch(pool, matchIds.m1, new Date(), { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.forced).toBe(true);
    expect(forced.predictions_scored).toBe(0);
    expect(forced.predictions_already_scored).toBe(0);
    expect(forced.predictions_corrected).toBe(4);
    expect(forced.points_awarded).toBe(0);
    expect(forced.points_adjusted).toBe(-13);
    expect(await scoringOf(predIds.m1a)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m1b)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m1c)).toEqual({ points_total: 3, points_score: 0, points_winner: 3, points_scorer: 0 });
    expect(await scoringOf(predIds.m1d)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await countScoring(matchIds.m1)).toBe(4);

    // Histórico append-only: os 4 lançamentos originais estão
    // intactos (mesmo id, pontos e scored_at) e há 4 lançamentos
    // novos (adjustment_seq 1) com os pontos novos.
    const afterHistory = await historyOf(matchIds.m1);
    expect(afterHistory).toHaveLength(8);
    const originals = afterHistory.filter((h) => h.adjustment_seq === 0);
    expect(originals).toHaveLength(4);
    for (const orig of originalHistory) {
      const kept = originals.find((h) => h.id === orig.id);
      expect(kept).toBeDefined();
      expect(kept?.points_total).toBe(orig.points_total);
      // scored_at volta como Date do driver pg — compara o ISO.
      expect(new Date(kept?.scored_at as unknown as string).toISOString()).toBe(
        new Date(orig.scored_at as unknown as string).toISOString(),
      );
    }
    const adjustments = afterHistory.filter((h) => h.adjustment_seq === 1);
    expect(adjustments).toHaveLength(4);
    const byPred = new Map(adjustments.map((h) => [h.prediction_id, h.points_total]));
    expect(byPred.get(predIds.m1a)).toBe(0);
    expect(byPred.get(predIds.m1b)).toBe(0);
    expect(byPred.get(predIds.m1c)).toBe(3);
    expect(byPred.get(predIds.m1d)).toBe(0);
  });

  it('(b) --force sem mudanças: already_scored, corrected = 0, nenhum lançamento novo', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m1, new Date(), { force: true });
    expect(summary.ok).toBe(true);
    expect(summary.forced).toBe(true);
    expect(summary.predictions_scored).toBe(0);
    expect(summary.predictions_already_scored).toBe(4);
    expect(summary.predictions_corrected).toBe(0);
    expect(summary.points_adjusted).toBe(0);
    expect(await countHistory(matchIds.m1)).toBe(8);
  });

  it('(c) filtro de pontualidade vale na re-apuração: tardio fora, pontual corrigido', async () => {
    const first = await scoreBolaoMatch(pool, matchIds.m2);
    expect(first.ok).toBe(true);
    expect(first.predictions_scored).toBe(1);
    expect(first.predictions_skipped_late).toBe(1);
    expect(await scoringOf(predIds.m2b)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m2a)).toBeNull();
    expect(await countHistory(matchIds.m2)).toBe(1);

    await correctResult(matchIds.m2, 0, 1);
    const forced = await scoreBolaoMatch(pool, matchIds.m2, new Date(), { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.predictions_scored).toBe(0);
    expect(forced.predictions_skipped_late).toBe(1);
    expect(forced.predictions_corrected).toBe(1);
    expect(forced.points_adjusted).toBe(-10);
    // O pontual foi corrigido (10 → 0); o tardio continua sem
    // scoring e sem histórico.
    expect(await scoringOf(predIds.m2b)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predIds.m2a)).toBeNull();
    expect(await countHistory(matchIds.m2)).toBe(2);
  });

  it('(d) kickoff_at NULL + --force: corrigido normalmente, com kickoff_null: true', async () => {
    const first = await scoreBolaoMatch(pool, matchIds.m3);
    expect(first.ok).toBe(true);
    expect(first.kickoff_null).toBe(true);
    expect(first.predictions_scored).toBe(1);
    expect(await scoringOf(predIds.m3a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });

    await correctResult(matchIds.m3, 2, 2);
    const forced = await scoreBolaoMatch(pool, matchIds.m3, new Date(), { force: true });
    expect(forced.ok).toBe(true);
    expect(forced.kickoff_null).toBe(true);
    expect(forced.predictions_corrected).toBe(1);
    expect(forced.points_adjusted).toBe(-10);
    expect(await scoringOf(predIds.m3a)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await countHistory(matchIds.m3)).toBe(2);
  });

  // (e) dispara o CLI 4 vezes via `npx tsx` — sob a carga paralela
  // da suite completa isso passa dos 5 s padrão do vitest; por
  // isso o timeout explícito (o mesmo motivo do flake de timeout
  // já documentado em categories-items).
  it('(e) CLI: --match --force corrige; --match sem --force não muda; --edition --force agrega', { timeout: 60000 }, async () => {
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
      // m4: apurado pelo CLI sem --force (10 pts).
      const out1 = runCli(['--match', matchIds.m4]);
    const s1 = JSON.parse(out1) as Record<string, unknown>;
    expect(s1.ok).toBe(true);
    expect(s1.forced).toBe(false);
    expect(s1.predictions_scored).toBe(1);
    expect(s1.points_awarded).toBe(10);
    expect(await scoringOf(predIds.m4a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });

    // Placar corrigido para 0x1. Sem --force, nada muda.
    await correctResult(matchIds.m4, 0, 1);
    const out2 = runCli(['--match', matchIds.m4]);
    const s2 = JSON.parse(out2) as Record<string, unknown>;
    expect(s2.ok).toBe(true);
    expect(s2.predictions_already_scored).toBe(1);
    expect(s2.predictions_corrected).toBe(0);
    expect(await scoringOf(predIds.m4a)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });

    // Com --force, corrige (10 → 0).
    const out3 = runCli(['--match', matchIds.m4, '--force']);
    const s3 = JSON.parse(out3) as Record<string, unknown>;
    expect(s3.ok).toBe(true);
    expect(s3.forced).toBe(true);
    expect(s3.predictions_corrected).toBe(1);
    expect(s3.points_adjusted).toBe(-10);
    expect(await scoringOf(predIds.m4a)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await countHistory(matchIds.m4)).toBe(2);

    // m5: apurado (10 pts) e corrigido para 1x1 — só o --edition
    // --force vai corrigir (10 → 0). Os demais jogos já estão
    // corrigidos: already_scored.
    const s5 = await scoreBolaoMatch(pool, matchIds.m5);
    expect(s5.predictions_scored).toBe(1);
    await correctResult(matchIds.m5, 1, 1);
    const out4 = runCli(['--edition', editionId, '--force']);
    const s4 = JSON.parse(out4) as Record<string, unknown>;
    expect(s4.ok).toBe(true);
    expect(s4.forced).toBe(true);
    expect(s4.matches_total).toBe(5); // m1–m5 finalizados; m6 fora
    expect(s4.matches_scored).toBe(5);
    expect(s4.predictions_corrected).toBe(1);
    expect(s4.points_adjusted).toBe(-10);
    expect(s4.predictions_already_scored).toBe(7); // m1:4, m2:1, m3:1, m4:1
    expect(s4.predictions_skipped_late).toBe(1); // o tardio de m2
    expect(await scoringOf(predIds.m5a)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    } finally {
      const closed = await closeBolaoEdition(pool, editionId);
      expect(closed.ok).toBe(true);
    }
  });

  it('(f) jogo sem resultado + --force → ok: false, nada escrito', async () => {
    const summary = await scoreBolaoMatch(pool, matchIds.m6, new Date(), { force: true });
    expect(summary.ok).toBe(false);
    expect(summary.forced).toBe(true);
    expect(summary.reason).toBe('jogo sem resultado registrado');
    expect(summary.predictions_scored).toBe(0);
    expect(await countScoring(matchIds.m6)).toBe(0);
    expect(await countHistory(matchIds.m6)).toBe(0);
  });
});
