// bolao-b0.test.ts — fundação de dados do Bolão (etapa B0, migration 011).
// Teste de integração REAL contra o Postgres local (mesmo padrão de
// test/videos-dedup.test.ts). Se o banco não estiver acessível, o bloco
// de banco é pulado com aviso.
//
// O que é pinado aqui:
//   (a) migration 011 aplica 2x sem erro e cria as 5 tabelas
//       (bolao_editions, bolao_matches, bolao_match_players,
//       bolao_predictions, bolao_scoring);
//   (b) editions: unique(name, season) e CHECK de status;
//   (c) matches: FK para a edição, placar sempre os dois lados juntos
//       ou NULL nos dois, placar negativo rejeitado, time contra ele
//       mesmo rejeitado;
//   (d) match_players: unique(match_id, player_name) e CHECK de team;
//   (e) predictions: um palpite por usuário por jogo, FK para users,
//       goleador opcional (NULL), placar negativo rejeitado;
//   (f) scoring: uma linha por palpite e total = soma dos componentes;
//   (g) cascata: apagar a edição apaga jogos, jogadores, palpites e
//       apuração.
//
// A B0 só cria o schema: nenhum cálculo de pontos é testado aqui (B4).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

const MIGRATION_011 = '011_bolao_fundacao.sql';
const EDITION_NAME = 'BOLAO-B0-TESTE Carioca';
const EDITION_SEASON = '2099';
const TEST_EMAIL = 'bolao-b0-teste@exemplo.local';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b0.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Aplica as migrations 001–011 (idempotentes), como src/migrate.ts.
  // Corridas conhecidas: outros arquivos de teste aplicam as mesmas
  // migrations em paralelo no beforeAll deles; dois CREATE TABLE
  // IF NOT EXISTS simultâneos podem colidir no tipo composto da
  // tabela (duplicate key em pg_type_typname_nsp_index) e duas
  // sessões de DDL nas mesmas tabelas podem travar por ordem de
  // locks (deadlock 40P01) — é corrida de DDL, não erro da
  // migration. Nesses casos específicos, tenta de novo (as
  // migrations são idempotentes); qualquer outro erro falha direto,
  // sem retry.
  const dir = path.resolve(process.cwd(), 'db', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    await applySqlWithRetry(pool, sql);
  }
}

// Aplica um arquivo SQL com retry nas corridas CONHECIDAS de DDL
// entre arquivos de teste (que aplicam as migrations em paralelo):
//   - 'pg_type_typname_nsp_index' (retry original deste arquivo);
//   - deadlock (40P01): duas sessões aplicando DDL nas mesmas
//     tabelas travam por ordem de locks — o Postgres aborta uma e
//     o retry reaplica (idempotente). Visto na suite completa
//     (B2: deadlock na 013; B1 (a): deadlock na 012).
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

describe.skipIf(!dbAvailable)('bolão B0 — fundação de dados (Postgres real)', () => {
  let pool: pg.Pool;
  let editionId = '';
  let matchId = '';
  let playerHomeId = '';
  let playerAwayId = '';
  let userId = '';
  let predictionId = '';

  async function tableExists(table: string): Promise<boolean> {
    const { rows } = await queryWithDeadlockRetry<{ exists: boolean }>(pool,
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = $1
       ) AS exists`,
      [table],
    );
    return rows[0].exists;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);
    // Resto de rodada interrompida: e-mails fixos deste arquivo —
    // sem a pré-limpeza, o INSERT abaixo bate no UNIQUE de
    // users.email na rodada seguinte.
    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE name = $1 AND season = $2', [
      EDITION_NAME,
      EDITION_SEASON,
    ]);
    await queryWithDeadlockRetry(pool,
      `DELETE FROM users WHERE email IN ($1,
        'bolao-b0-teste-neg@exemplo.local', 'bolao-b0-teste-2@exemplo.local',
        'bolao-b0-teste-3@exemplo.local', 'bolao-b0-teste-4@exemplo.local')`,
      [TEST_EMAIL],
    );
    // Massa base compartilhada: edição + jogo + jogadores + usuário.
    // Nomes únicos de teste para não colidir com outros arquivos que
    // rodam em paralelo no mesmo banco.
    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;
    const match = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z') RETURNING id`,
      [editionId],
    );
    matchId = match.rows[0].id;
    const home = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_match_players (match_id, player_name, team)
       VALUES ($1, 'Vegetti', 'home') RETURNING id`,
      [matchId],
    );
    playerHomeId = home.rows[0].id;
    const away = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_match_players (match_id, player_name, team)
       VALUES ($1, 'Atacante do Madureira', 'away') RETURNING id`,
      [matchId],
    );
    playerAwayId = away.rows[0].id;
    const user = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [TEST_EMAIL],
    );
    userId = user.rows[0].id;
    const prediction = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score, scorer_player_id)
       VALUES ($1, $2, 2, 1, $3) RETURNING id`,
      [userId, matchId, playerHomeId],
    );
    predictionId = prediction.rows[0].id;
  });

  afterAll(async () => {
    // A cascata apaga jogos, jogadores, palpites e apuração; o usuário
    // de teste é apagado à parte (não depende da edição).
    if (editionId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    if (userId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [userId]);
    }
    await pool.end();
  });

  it('(a) migration 011 aplica 2x sem erro e cria as 5 tabelas', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', MIGRATION_011),
      'utf8',
    );
    await applySqlWithRetry(pool, sql);
    await applySqlWithRetry(pool, sql);
    for (const table of [
      'bolao_editions',
      'bolao_matches',
      'bolao_match_players',
      'bolao_predictions',
      'bolao_scoring',
    ]) {
      expect(await tableExists(table)).toBe(true);
    }
  });

  it('(b) editions: mesma dupla (name, season) rejeitada; status inválido rejeitado', async () => {
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_editions (name, season, status) VALUES ($1, $2, 'draft')`,
        [EDITION_NAME, EDITION_SEASON],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_editions (name, season, status) VALUES ('BOLAO-B0-TESTE Outro', '2099', 'aberta')`,
      ),
    ).rejects.toThrow(/check/i);
  });

  it('(c) matches: FK para edição, placar meio-preenchido, negativo e time contra si mesmo rejeitados', async () => {
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
         VALUES (gen_random_uuid(), 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z')`,
      ),
    ).rejects.toThrow(/foreign key|violates/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, home_score)
         VALUES ($1, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z', 2)`,
        [editionId],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, home_score, away_score)
         VALUES ($1, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z', -1, 0)`,
        [editionId],
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
         VALUES ($1, 1, 'Vasco', 'Vasco', '2099-01-13T19:00:00.000Z')`,
        [editionId],
      ),
    ).rejects.toThrow(/check/i);
  });

  it('(d) match_players: mesmo jogador duas vezes no jogo rejeitado; team inválido rejeitado', async () => {
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_match_players (match_id, player_name, team)
         VALUES ($1, 'Vegetti', 'home')`,
        [matchId],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_match_players (match_id, player_name, team)
         VALUES ($1, 'Outro Jogador', 'banco')`,
        [matchId],
      ),
    ).rejects.toThrow(/check/i);
    expect(playerAwayId).not.toBe('');
  });

  it('(e) predictions: segundo palpite do mesmo usuário no jogo rejeitado; usuário inexistente rejeitado; goleador opcional', async () => {
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
         VALUES ($1, $2, 1, 1)`,
        [userId, matchId],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
         VALUES (gen_random_uuid(), $1, 1, 1)`,
        [matchId],
      ),
    ).rejects.toThrow(/foreign key|violates/i);
    // Placar negativo rejeitado (usuário novo, para não bater no unique
    // de um palpite por usuário por jogo antes do CHECK).
    const negative = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO users (email) VALUES ('bolao-b0-teste-neg@exemplo.local') RETURNING id`,
      [],
    );
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
         VALUES ($1, $2, -1, 0)`,
        [negative.rows[0].id, matchId],
      ),
    ).rejects.toThrow(/check/i);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [negative.rows[0].id]);
    // Goleador opcional: outro usuário palpitando sem goleador entra.
    const other = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO users (email) VALUES ('bolao-b0-teste-2@exemplo.local') RETURNING id`,
      [],
    );
    const noScorer = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score, scorer_player_id)
       VALUES ($1, $2, 0, 0, NULL) RETURNING id`,
      [other.rows[0].id, matchId],
    );
    expect(noScorer.rows[0].id).toBeTruthy();
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [other.rows[0].id]);
  });

  it('(f) scoring: uma linha por palpite; total diferente da soma rejeitado', async () => {
    const row = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer, scored_at)
       VALUES ($1, 15, 10, 0, 5, now()) RETURNING id`,
      [predictionId],
    );
    expect(row.rows[0].id).toBeTruthy();
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer)
         VALUES ($1, 0, 0, 0, 0)`,
        [predictionId],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer)
         VALUES (gen_random_uuid(), 10, 10, 3, 0)`,
      ),
    ).rejects.toThrow(/foreign key|violates|check/i);
    // Total 14 com componentes 10+0+5 = 15: o CHECK de soma barra.
    const other = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO users (email) VALUES ('bolao-b0-teste-3@exemplo.local') RETURNING id`,
      [],
    );
    const pred = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
       VALUES ($1, $2, 3, 0) RETURNING id`,
      [other.rows[0].id, matchId],
    );
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer)
         VALUES ($1, 14, 10, 0, 5)`,
        [pred.rows[0].id],
      ),
    ).rejects.toThrow(/check/i);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [other.rows[0].id]);
  });

  it('(g) cascata: apagar a edição apaga jogos, jogadores, palpites e apuração', async () => {
    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-B0-TESTE Cascata', '2099', 'draft') RETURNING id`,
      [],
    );
    const edId = edition.rows[0].id;
    const match = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
       VALUES ($1, 1, 'Vasco', 'Flamengo', '2099-01-20T19:00:00.000Z') RETURNING id`,
      [edId],
    );
    const mId = match.rows[0].id;
    const player = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_match_players (match_id, player_name, team)
       VALUES ($1, 'Vegetti', 'home') RETURNING id`,
      [mId],
    );
    const user = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO users (email) VALUES ('bolao-b0-teste-4@exemplo.local') RETURNING id`,
      [],
    );
    const pred = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score, scorer_player_id)
       VALUES ($1, $2, 2, 0, $3) RETURNING id`,
      [user.rows[0].id, mId, player.rows[0].id],
    );
    await queryWithDeadlockRetry(pool,
      `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer)
       VALUES ($1, 10, 10, 0, 0)`,
      [pred.rows[0].id],
    );
    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [edId]);
    const counts = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT
         (SELECT COUNT(*) FROM bolao_matches WHERE id = $1) +
         (SELECT COUNT(*) FROM bolao_match_players WHERE match_id = $1) +
         (SELECT COUNT(*) FROM bolao_predictions WHERE match_id = $1) +
         (SELECT COUNT(*) FROM bolao_scoring WHERE prediction_id = $2) AS n`,
      [mId, pred.rows[0].id],
    );
    expect(Number(counts.rows[0].n)).toBe(0);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [user.rows[0].id]);
  });
});
