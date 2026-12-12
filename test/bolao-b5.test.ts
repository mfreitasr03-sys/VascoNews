// bolao-b5.test.ts — operação do Bolão (etapa B5): gatilho da
// apuração no sync, abertura/fechamento de edições, achados nº 2,
// 3, 4 e 7 da revisão de terceira via da PR #36, regulamento.
// Teste de integração REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b4-followup.test.ts e test/bolao-b3.test.ts).
// Se o banco não estiver acessível, o bloco é pulado com aviso.
//
// O que é pinado aqui (dados sintéticos — nenhum jogo do Carioca
// foi disputado ainda; estreia 13/01/2027):
//   (a) gatilho: sync FERJ com jogo finalizado apura
//       automaticamente (10 pts); 2ª rodada não duplica
//       (already_scored, sem lançamento novo);
//   (b) correção automática: sync com --force após mudança de
//       placar re-apura com --force (10 → 0 e 0 → 3, ajuste no
//       histórico, sem reescrever o original);
//   (c) gatilho pula edição 'draft' (skipped, sem escrita) e apura
//       na rodada após a abertura, sem ação manual;
//   (d) transições de edição: draft → open → closed, com recusas
//       (fechar draft, reabrir closed, abrir com outra aberta,
//       edição inexistente);
//   (e) endpoints admin POST /bolao/admin/editions/:id/open|close
//       (401 sem token, 404, 409) e edição 'closed' bloqueia
//       palpite novo (409), enquanto 'draft' e 'open' aceitam;
//   (f) ranking sem pontos órfãos (achado nº 2): jogo que deixa
//       de ser 'finished' some do ranking; voltando a 'finished',
//       os pontos voltam sem re-apurar;
//   (g) usuário só com palpite tardio aparece no ranking com 0
//       (achado nº 3), em vez de sumir;
//   (h) corrida B3↔B4 (achado nº 4): palpite editado enquanto o
//       jogo vira 'finished' é recusado (409) — a trava é lida
//       dentro da transação, com FOR UPDATE;
//   (i) apuração concorrente: 5 chamadas simultâneas no mesmo
//       jogo — uma apura, as demais already_scored, sem erro nem
//       duplicata;
//   (j) CLI recusa edição 'draft' (exit 1, ok: false) e apura
//       depois da abertura.
//
// Sem autor do gol em lugar nenhum: nenhum teste usa
// scorer_player_id e points_scorer é sempre 0.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setAuthVerifier } from '../src/bolao/auth.js';
import { scoreBolaoMatch } from '../src/bolao/score.js';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { openBolaoEdition, closeBolaoEdition } from '../src/bolao/editions.js';
import { syncBolaoFerj } from '../src/bolao/sync-ferj.js';
import type {
  FerjClient,
  FerjMatch,
  FerjMonthPage,
  FerjUsage,
} from '../src/bolao/ferj.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres: <redacted>';

// Valores FALSOS, só para o servidor considerar a auth configurada
// (o verificador é stubado; nada sai à rede).
process.env.SUPABASE_URL = 'https://bolao-b5-teste.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-key-falsa-de-teste';
process.env.INGEST_TOKEN = 'token-b5-teste';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b5.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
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

const USER_A = randomUUID(); // Zeca
const USER_B = randomUUID(); // Beto
const USER_C = randomUUID(); // Rui

async function tokenStub(token: string) {
  if (token === 'token-usuario-a') return { id: USER_A, email: 'bolao-b5-zeca@exemplo.local' };
  if (token === 'token-usuario-b') return { id: USER_B, email: 'bolao-b5-beto@exemplo.local' };
  if (token === 'token-usuario-c') return { id: USER_C, email: 'bolao-b5-rui@exemplo.local' };
  return null;
}

/** Fake do cliente da FERJ: devolve os jogos prontos (sem HTML). */
class FakeFerjClient implements FerjClient {
  constructor(private matches: FerjMatch[]) {}
  usage(): FerjUsage {
    return { date: '2027-01-13', requests: 1 };
  }
  async fetchMonth(year: number, month: number): Promise<FerjMonthPage> {
    return {
      year, month, matches: this.matches,
      skippedBlocks: 0, ignoredOtherCompetitions: 0, requestsUsed: 1,
    };
  }
  async fetchDay(year: number, month: number, day: number): Promise<FerjMonthPage> {
    void day;
    return {
      year, month, matches: [],
      skippedBlocks: 0, ignoredOtherCompetitions: 0, requestsUsed: 1,
    };
  }
}

const COMPETICAO_SERIE_A = 'ESTADUAL · PROFISSIONAL · SÉRIE A';

function ferjMatch(
  date: string,
  homeTeam: string,
  awayTeam: string,
  status: 'scheduled' | 'finished' | 'cancelled',
  homeScore: number | null,
  awayScore: number | null,
  time: string | null = '19:00',
): FerjMatch {
  return {
    date, time, status, competition: COMPETICAO_SERIE_A,
    homeTeam, awayTeam, homeScore, awayScore, venue: null,
  };
}

describe.skipIf(!dbAvailable)('bolão B5 — operação (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  // Edições dedicadas desta suíte (nomes únicos; apagadas no fim).
  let editionGatilho = '';
  let editionDraft = '';
  let editionAdmin = '';
  let editionRanking = '';
  let editionCorrida = '';
  let editionConcorrencia = '';
  let editionCli = '';
  let matchGatilho = '';
  let matchDraft = '';
  let matchAdmin = '';
  let matchRanking = '';
  let matchCorrida = '';
  let matchConcorrencia = '';
  let matchCli = '';

  function authHeaders(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  function adminHeaders() {
    return { authorization: 'Bearer token-b5-teste' };
  }

  async function createEdition(name: string, status = 'draft'): Promise<string> {
    const { rows } = await queryWithRetry(() =>
      queryWithDeadlockRetry<{ id: string }>(pool,
        `INSERT INTO bolao_editions (name, season, status) VALUES ($1, '2099', $2) RETURNING id`,
        [name, status],
      ),
    );
    return rows[0].id;
  }

  // Abrir com retry: a regra é UMA edição 'open' por vez no banco
  // INTEIRO (não por arquivo) — outro arquivo em paralelo pode ter
  // a sua aberta por alguns segundos (B4 (j) e follow-up (e) abrem
  // a sua para o CLI). Todas são transitórias; espera até a vez.
  async function openEditionWithRetry(editionId: string) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const result = await openBolaoEdition(pool, editionId);
      if (result.ok) return result;
      if (result.error !== 'outra edicao ja esta aberta') {
        throw new Error(`abertura recusada: ${result.error}`);
      }
      if (attempt === 119) {
        throw new Error('outra edicao segue aberta apos 30 s');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('openEditionWithRetry: sem tentativas');
  }

  async function openEditionHttpWithRetry(editionId: string) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await app.inject({
        method: 'POST', url: `/bolao/admin/editions/${editionId}/open`, headers: adminHeaders(),
      });
      if (res.statusCode === 200) return res;
      const body = res.json() as Record<string, unknown>;
      if (res.statusCode === 409 && body.error === 'outra edicao ja esta aberta') {
        if (attempt === 119) throw new Error('outra edicao segue aberta apos 30 s');
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      throw new Error(`abertura HTTP inesperada: ${res.statusCode} ${JSON.stringify(body)}`);
    }
    throw new Error('openEditionHttpWithRetry: sem tentativas');
  }

  async function insertUser(id: string, email: string): Promise<void> {
    await queryWithRetry(() =>
      queryWithDeadlockRetry(pool, 'INSERT INTO users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, email]),
    );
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

  async function countScoring(matchId: string): Promise<number> {
    // Leitura com retry: o JOIN pode fechar ciclo de locks de
    // tabela com o DDL das migrations de outro arquivo em paralelo
    // (deadlock observado sob carga dupla, 2026-12-11) — mesmo
    // padrão do ranking em produção, sem tocar na asserção.
    const { rows } = await queryWithDeadlockRetry<{ n: string }>(
      pool,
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

  async function matchRow(matchId: string) {
    const { rows } = await queryWithDeadlockRetry<{
      id: string;
      status: string;
      home_score: number | null;
      away_score: number | null;
    }>(pool, 'SELECT id, status, home_score, away_score FROM bolao_matches WHERE id = $1', [matchId]);
    return rows[0];
  }

  function runCli(args: string[]): string {
    return execFileSync('npx', ['tsx', 'src/bolao/score-cli.ts', ...args], {
      env: { ...process.env, DATABASE_URL },
      timeout: 60000,
      encoding: 'utf8',
    });
  }

  function runCliExpectFail(args: string[]): string {
    try {
      runCli(args);
    } catch (err) {
      return String((err as { stdout?: unknown }).stdout ?? err);
    }
    throw new Error(`CLI deveria falhar: ${args.join(' ')}`);
  }

  async function createProfile(token: string, name: string, phone: string) {
    const res = await app.inject({
      method: 'POST', url: '/bolao/profile',
      headers: authHeaders(token),
      payload: { name, phone, age_confirmed: true },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as Record<string, any>;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    await applyMigrations(pool);
    setAuthVerifier(tokenStub);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    for (const name of [
      'BOLAO-B5-TESTE Gatilho', 'BOLAO-B5-TESTE Draft', 'BOLAO-B5-TESTE Admin',
      'BOLAO-B5-TESTE Ranking', 'BOLAO-B5-TESTE Corrida',
      'BOLAO-B5-TESTE Concorrencia', 'BOLAO-B5-TESTE CLI',
      'BOLAO-B5-TESTE Transicoes A', 'BOLAO-B5-TESTE Transicoes B',
      'BOLAO-B5-TESTE Transicoes C',
    ]) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE (name, season) = ($1, $2)', [name, '2099']);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [[USER_A, USER_B, USER_C]]);
    // Os e-mails são fixos e o id é aleatório por rodada: uma
    // rodada anterior interrompida pode ter deixado a linha com o
    // MESMO e-mail e OUTRO id (o DELETE por id acima não a pega)
    // — apaga por e-mail também, senão o insert viola
    // users_email_key (mesmo padrão dos testes B4/follow-up).
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3)', [
      'bolao-b5-zeca@exemplo.local',
      'bolao-b5-beto@exemplo.local',
      'bolao-b5-rui@exemplo.local',
    ]);

    await insertUser(USER_A, 'bolao-b5-zeca@exemplo.local');
    await insertUser(USER_B, 'bolao-b5-beto@exemplo.local');
    await insertUser(USER_C, 'bolao-b5-rui@exemplo.local');

    editionGatilho = await createEdition('BOLAO-B5-TESTE Gatilho');
    editionDraft = await createEdition('BOLAO-B5-TESTE Draft');
    editionAdmin = await createEdition('BOLAO-B5-TESTE Admin');
    editionRanking = await createEdition('BOLAO-B5-TESTE Ranking');
    editionCorrida = await createEdition('BOLAO-B5-TESTE Corrida');
    editionConcorrencia = await createEdition('BOLAO-B5-TESTE Concorrencia');
    editionCli = await createEdition('BOLAO-B5-TESTE CLI');
  });

  afterAll(async () => {
    for (const name of [
      'BOLAO-B5-TESTE Gatilho', 'BOLAO-B5-TESTE Draft', 'BOLAO-B5-TESTE Admin',
      'BOLAO-B5-TESTE Ranking', 'BOLAO-B5-TESTE Corrida',
      'BOLAO-B5-TESTE Concorrencia', 'BOLAO-B5-TESTE CLI',
    ]) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE (name, season) = ($1, $2)', [name, '2099']);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [[USER_A, USER_B, USER_C]]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email IN ($1, $2, $3)', [
      'bolao-b5-zeca@exemplo.local',
      'bolao-b5-beto@exemplo.local',
      'bolao-b5-rui@exemplo.local',
    ]);
    setAuthVerifier(null);
    await pool.end();
  });
  it('(a) gatilho: sync com jogo finalizado apura automaticamente; 2ª rodada não duplica', async () => {
    // 1ª rodada: jogo agendado (sem resultado) — nada para apurar.
    const scheduled = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-13', 'Vasco da Gama', 'Madureira', 'scheduled', null, null),
      ]),
      editionId: editionGatilho,
      today: '2027-01-13',
    });
    expect(scheduled.ok).toBe(true);
    expect(scheduled.results_recorded).toBe(0);
    expect(scheduled.scoring?.matches_total).toBe(0);
    const row = await matchRow(
      (await queryWithDeadlockRetry<{ id: string }>(pool,
        `SELECT id FROM bolao_matches WHERE edition_id = $1`,
        [editionGatilho],
      )).rows[0].id,
    );
    matchGatilho = row.id;
    expect(row.status).toBe('scheduled');

    // Palpites antes do apito (updated_at anterior ao kickoff).
    const predA = await insertPrediction(USER_A, matchGatilho, 2, 1, '2027-01-12T12:00:00Z');
    const predB = await insertPrediction(USER_B, matchGatilho, 1, 2, '2027-01-12T12:00:00Z');

    // A edição nasce 'draft' e o gatilho só apura edição aberta ou
    // fechada: abre antes do resultado chegar.
    expect((await openEditionWithRetry(editionGatilho)).ok).toBe(true);

    // 2ª rodada: resultado 2x1 — registra E apura no mesmo giro.
    const finished = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-13', 'Vasco da Gama', 'Madureira', 'finished', 2, 1),
      ]),
      editionId: editionGatilho,
      today: '2027-01-13',
    });
    expect(finished.ok).toBe(true);
    expect(finished.results_recorded).toBe(1);
    expect(finished.scoring?.matches_total).toBe(1);
    expect(finished.scoring?.matches_scored).toBe(1);
    expect(finished.scoring?.points_awarded).toBe(10);
    expect(await scoringOf(predA)).toEqual({ points_total: 10, points_score: 10, points_winner: 0, points_scorer: 0 });
    expect(await scoringOf(predB)).toEqual({ points_total: 0, points_score: 0, points_winner: 0, points_scorer: 0 });
    expect(await countHistory(matchGatilho)).toBe(2);

    // 3ª rodada, mesmo placar: already_scored, sem duplicar nada.
    const again = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-13', 'Vasco da Gama', 'Madureira', 'finished', 2, 1),
      ]),
      editionId: editionGatilho,
      today: '2027-01-13',
    });
    expect(again.ok).toBe(true);
    expect(again.results_recorded).toBe(0);
    expect(again.scoring?.matches_already_scored).toBe(1);
    expect(again.scoring?.points_awarded).toBe(0);
    expect(await countScoring(matchGatilho)).toBe(2);
    expect(await countHistory(matchGatilho)).toBe(2);
  });

  it('(b) correção automática: sync com --force corrige os pontos', async () => {
    // Placar corrigido para 0x3: A (2x1) 10 → 0, B (1x2) 0 → 3.
    const corrected = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-13', 'Vasco da Gama', 'Madureira', 'finished', 0, 3),
      ]),
      editionId: editionGatilho,
      today: '2027-01-13',
      force: true,
    });
    expect(corrected.ok).toBe(true);
    expect(corrected.results_recorded).toBe(1);
    expect(corrected.scoring?.matches_corrected).toBe(1);
    expect(corrected.scoring?.points_adjusted).toBe(-7);
    const rows = await queryWithDeadlockRetry<{ user_id: string; points_total: number }>(pool,
      `SELECT p.user_id, s.points_total FROM bolao_scoring s
        JOIN bolao_predictions p ON p.id = s.prediction_id
       WHERE p.match_id = $1`,
      [matchGatilho],
    );
    const byUser = new Map(rows.rows.map((r) => [r.user_id, r.points_total]));
    expect(byUser.get(USER_A)).toBe(0);
    expect(byUser.get(USER_B)).toBe(3);
    // Histórico: 2 originais intactos + 2 ajustes (seq 1).
    expect(await countHistory(matchGatilho)).toBe(4);
    const seqs = await queryWithDeadlockRetry<{ adjustment_seq: number }>(pool,
      'SELECT adjustment_seq FROM bolao_points_history WHERE match_id = $1 ORDER BY adjustment_seq',
      [matchGatilho],
    );
    expect(seqs.rows.map((r) => r.adjustment_seq)).toEqual([0, 0, 1, 1]);
    // Fecha a edição: a regra é UMA edição 'open' por vez — os
    // testes seguintes abrem as suas.
    expect((await closeBolaoEdition(pool, editionGatilho)).ok).toBe(true);
  });

  it("(c) gatilho pula edição 'draft' e apura na rodada após a abertura", async () => {
    // Jogo finalizado 1x0 numa edição 'draft': resultado entra,
    // apuração não.
    const first = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-24', 'Fluminense', 'Vasco da Gama', 'finished', 1, 0),
      ]),
      editionId: editionDraft,
      today: '2027-01-24',
    });
    expect(first.ok).toBe(true);
    expect(first.results_recorded).toBe(1);
    expect(first.scoring?.matches_total).toBe(1);
    expect(first.scoring?.matches_skipped).toBe(1);
    expect(first.scoring?.skipped_reason).toMatch(/draft/);
    matchDraft = (
      await queryWithDeadlockRetry<{ id: string }>(pool, `SELECT id FROM bolao_matches WHERE edition_id = $1`, [editionDraft])
    ).rows[0].id;
    expect(await countScoring(matchDraft)).toBe(0);

    // Palpite pontual (antes do apito).
    await insertPrediction(USER_A, matchDraft, 1, 0, '2027-01-23T12:00:00Z');

    // 2ª rodada, ainda 'draft': continua pulando.
    const second = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-24', 'Fluminense', 'Vasco da Gama', 'finished', 1, 0),
      ]),
      editionId: editionDraft,
      today: '2027-01-24',
    });
    expect(second.scoring?.matches_skipped).toBe(1);
    expect(await countScoring(matchDraft)).toBe(0);

    // Abertura: a próxima rodada apura, sem ação manual.
    expect((await openEditionWithRetry(editionDraft)).ok).toBe(true);
    const third = await syncBolaoFerj(pool, {
      client: new FakeFerjClient([
        ferjMatch('2027-01-24', 'Fluminense', 'Vasco da Gama', 'finished', 1, 0),
      ]),
      editionId: editionDraft,
      today: '2027-01-24',
    });
    expect(third.scoring?.matches_scored).toBe(1);
    expect(third.scoring?.points_awarded).toBe(10);
    expect(await countScoring(matchDraft)).toBe(1);
    // Fecha a edição: a regra é UMA edição 'open' por vez — os
    // testes seguintes abrem as suas.
    expect((await closeBolaoEdition(pool, editionDraft)).ok).toBe(true);
  });

  it('(d) transições de edição: draft → open → closed, com recusas', async () => {
    const t = await createEdition('BOLAO-B5-TESTE Transicoes A');
    const t2 = await createEdition('BOLAO-B5-TESTE Transicoes B');
    const t3 = await createEdition('BOLAO-B5-TESTE Transicoes C');
    try {
      // Fechar 'draft' é recusado: abra antes.
      const closeDraft = await closeBolaoEdition(pool, t3);
      expect(closeDraft.ok).toBe(false);
      expect(closeDraft.error).toBe('edicao em preparacao: abra antes de fechar');

      // Abrir: ok; abrir de novo: recusado.
      const opened = await openEditionWithRetry(t);
      expect(opened.ok).toBe(true);
      expect(opened.status).toBe('open');
      expect(opened.previous_status).toBe('draft');
      const reopened = await openBolaoEdition(pool, t);
      expect(reopened.ok).toBe(false);
      expect(reopened.error).toBe('edicao ja aberta');

      // Só uma edição 'open' por vez: T já está aberta (e nenhuma
      // outra edição deste arquivo está aberta agora).
      const other = await openBolaoEdition(pool, t2);
      expect(other.ok).toBe(false);
      expect(other.error).toBe('outra edicao ja esta aberta');

      // Fechar: ok; fechar de novo e reabrir: recusados.
      const closed = await closeBolaoEdition(pool, t);
      expect(closed.ok).toBe(true);
      expect(closed.status).toBe('closed');
      expect(closed.previous_status).toBe('open');
      expect((await closeBolaoEdition(pool, t)).error).toBe('edicao ja encerrada');
      expect((await openBolaoEdition(pool, t)).error).toBe('edicao encerrada nao pode ser reaberta');

      // Fechada a T, a T2 pode abrir.
      expect((await openEditionWithRetry(t2)).ok).toBe(true);
      expect((await closeBolaoEdition(pool, t2)).ok).toBe(true);

      // Inexistente: não encontrada.
      const missing = await openBolaoEdition(pool, randomUUID());
      expect(missing.ok).toBe(false);
      expect(missing.error).toBe('edicao nao encontrada');
      await expect(openBolaoEdition(pool, 'nao-e-uuid')).rejects.toThrow(/UUID/);
    } finally {
      for (const name of [
        'BOLAO-B5-TESTE Transicoes A',
        'BOLAO-B5-TESTE Transicoes B',
        'BOLAO-B5-TESTE Transicoes C',
      ]) {
        await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE (name, season) = ($1, $2)', [name, '2099']);
      }
    }
  });

  it("(e) endpoints admin de edições e 'closed' bloqueia palpite novo", async () => {
    // Jogo agendado (kickoff em 2099) na edição 'draft'.
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z') RETURNING id`,
      [editionAdmin],
    );
    matchAdmin = rows[0].id;
    await createProfile('token-usuario-a', 'Zeca', '(21) 99999-0001');

    // 'draft' aceita palpite (decisão B5).
    const created = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
      payload: { match_id: matchAdmin, home_score: 2, away_score: 1 },
    });
    expect(created.statusCode).toBe(200);

    // Admin sem token → 401; token errado → 401; id malformado → 400.
    const noToken = await app.inject({ method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/open` });
    expect(noToken.statusCode).toBe(401);
    const badToken = await app.inject({
      method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/open`,
      headers: { authorization: 'Bearer token-errado' },
    });
    expect(badToken.statusCode).toBe(401);
    const badId = await app.inject({
      method: 'POST', url: '/bolao/admin/editions/nao-e-uuid/open', headers: adminHeaders(),
    });
    expect(badId.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'POST', url: `/bolao/admin/editions/${randomUUID()}/open`, headers: adminHeaders(),
    });
    expect(missing.statusCode).toBe(404);

    // Abrir: 200; abrir de novo: 409.
    const opened = await openEditionHttpWithRetry(editionAdmin);
    expect(opened.statusCode).toBe(200);
    expect((opened.json() as Record<string, any>).edition.status).toBe('open');
    const reopened = await app.inject({
      method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/open`, headers: adminHeaders(),
    });
    expect(reopened.statusCode).toBe(409);

    // 'open' aceita alterar o palpite.
    const updated = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
      payload: { match_id: matchAdmin, home_score: 0, away_score: 0 },
    });
    expect(updated.statusCode).toBe(200);

    // Fechar: 200; palpite novo/alterado: 409; fechar de novo: 409;
    // reabrir: 409.
    const closed = await app.inject({
      method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/close`, headers: adminHeaders(),
    });
    expect(closed.statusCode).toBe(200);
    expect((closed.json() as Record<string, any>).edition.status).toBe('closed');
    const blocked = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
      payload: { match_id: matchAdmin, home_score: 1, away_score: 1 },
    });
    expect(blocked.statusCode).toBe(409);
    expect((blocked.json() as Record<string, any>).error).toMatch(/edicao encerrada/);
    expect(
      (await app.inject({
        method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/close`, headers: adminHeaders(),
      })).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({
        method: 'POST', url: `/bolao/admin/editions/${editionAdmin}/open`, headers: adminHeaders(),
      })).statusCode,
    ).toBe(409);
  });

  it('(f) ranking sem pontos órfãos: jogo fora de finished some; voltando, os pontos voltam', async () => {
    // Estado após (b): B 3 pts, A 0 — jogo 'finished'.
    const before = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionGatilho}&limit=20`,
    });
    expect(before.statusCode).toBe(200);
    const totalsBefore = ((before.json() as Record<string, any>).ranking as Array<Record<string, any>>).map(
      (r) => r.points_total,
    );
    expect(totalsBefore).toEqual([3, 0]);

    // O jogo deixa de ser 'finished' (só por manipulação direta no
    // banco — o sync nunca reverte): os pontos somem do ranking,
    // mas os usuários continuam aparecendo (com 0).
    await queryWithDeadlockRetry(pool, `UPDATE bolao_matches SET status = 'scheduled' WHERE id = $1`, [matchGatilho]);
    const gone = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionGatilho}&limit=21`,
    });
    expect(gone.statusCode).toBe(200);
    const totalsGone = ((gone.json() as Record<string, any>).ranking as Array<Record<string, any>>).map(
      (r) => r.points_total,
    );
    expect(totalsGone).toEqual([0, 0]);

    // Voltando a 'finished', os pontos voltam sem re-apurar.
    await queryWithDeadlockRetry(pool, `UPDATE bolao_matches SET status = 'finished' WHERE id = $1`, [matchGatilho]);
    const back = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionGatilho}&limit=22`,
    });
    expect(back.statusCode).toBe(200);
    const totalsBack = ((back.json() as Record<string, any>).ranking as Array<Record<string, any>>).map(
      (r) => r.points_total,
    );
    expect(totalsBack).toEqual([3, 0]);
    expect(await countScoring(matchGatilho)).toBe(2);
  });

  it('(g) usuário só com palpite tardio aparece no ranking com 0', async () => {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, status, home_score, away_score)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2027-01-13T19:00:00.000Z', 'finished', 2, 1) RETURNING id`,
      [editionRanking],
    );
    matchRanking = rows[0].id;
    // A pontual (2x1, antes do apito); C tardio (1x0, depois do apito).
    await insertPrediction(USER_A, matchRanking, 2, 1, '2027-01-12T12:00:00Z');
    await insertPrediction(USER_C, matchRanking, 1, 0, '2027-01-13T20:00:00Z');
    const summary = await scoreBolaoMatch(pool, matchRanking);
    expect(summary.ok).toBe(true);
    expect(summary.predictions_scored).toBe(1);
    expect(summary.predictions_skipped_late).toBe(1);

    const res = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionRanking}&limit=20`,
    });
    expect(res.statusCode).toBe(200);
    const ranking = (res.json() as Record<string, any>).ranking as Array<Record<string, any>>;
    expect(ranking.length).toBe(2);
    expect(ranking[0].points_total).toBe(10);
    expect(ranking[0].position).toBe(1);
    expect(ranking[0].scored_predictions).toBe(1);
    // Rui (C): só palpite tardio — aparece com 0, em vez de sumir.
    expect(ranking[1].points_total).toBe(0);
    expect(ranking[1].position).toBe(2);
    expect(ranking[1].scored_predictions).toBe(0);
  });

  it('(h) corrida B3↔B4: palpite editado enquanto o jogo vira finished é recusado', async () => {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z') RETURNING id`,
      [editionCorrida],
    );
    matchCorrida = rows[0].id;
    await createProfile('token-usuario-a', 'Zeca', '(21) 99999-0001');
    const created = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
      payload: { match_id: matchCorrida, home_score: 2, away_score: 1 },
    });
    expect(created.statusCode).toBe(200);

    // Trava a linha do jogo numa transação e, sem commitar, marca
    // o jogo como finalizado: o POST do handler fica bloqueado no
    // SELECT ... FOR UPDATE até o COMMIT — e então lê o jogo já
    // finalizado e recusa (409). No código antigo (leitura fora da
    // transação), o handler leria 'scheduled' e o palpite entraria.
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT * FROM bolao_matches WHERE id = $1 FOR UPDATE', [matchCorrida]);
      await locker.query(
        `UPDATE bolao_matches SET status = 'finished', home_score = 2, away_score = 1 WHERE id = $1`,
        [matchCorrida],
      );
      const pending = app.inject({
        method: 'POST', url: '/bolao/predictions',
        headers: authHeaders('token-usuario-a'),
        payload: { match_id: matchCorrida, home_score: 0, away_score: 0 },
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await locker.query('COMMIT');
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect((res.json() as Record<string, any>).error).toMatch(/travado/);
    } finally {
      locker.release();
    }

    // O palpite continua o original (2x1) — nada foi alterado.
    const list = await app.inject({
      method: 'GET', url: `/bolao/predictions?match_id=${matchCorrida}`,
      headers: authHeaders('token-usuario-a'),
    });
    expect(list.statusCode).toBe(200);
    const preds = (list.json() as Record<string, any>).predictions as Array<Record<string, any>>;
    expect(preds.length).toBe(1);
    expect(preds[0].home_score).toBe(2);
    expect(preds[0].away_score).toBe(1);
  });

  it('(i) apuração concorrente: 5 chamadas simultâneas, uma apura, sem duplicata', async () => {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, status, home_score, away_score)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2027-01-13T19:00:00.000Z', 'finished', 2, 1) RETURNING id`,
      [editionConcorrencia],
    );
    matchConcorrencia = rows[0].id;
    await insertPrediction(USER_A, matchConcorrencia, 2, 1, '2027-01-12T12:00:00Z');
    await insertPrediction(USER_B, matchConcorrencia, 0, 3, '2027-01-12T12:00:00Z');

    const results = await Promise.all(
      Array.from({ length: 5 }, () => scoreBolaoMatch(pool, matchConcorrencia)),
    );
    expect(results.every((s) => s.ok)).toBe(true);
    const scored = results.filter((s) => s.predictions_scored === 2);
    const already = results.filter((s) => s.predictions_already_scored === 2);
    expect(scored.length).toBe(1);
    expect(already.length).toBe(4);
    expect(scored[0].points_awarded).toBe(10);
    expect(await countScoring(matchConcorrencia)).toBe(2);
    expect(await countHistory(matchConcorrencia)).toBe(2);
  });

  it("(j) CLI recusa edição 'draft' e apura depois da abertura", { timeout: 60000 }, async () => {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, status, home_score, away_score)
       VALUES ($1, 1, 'Vasco', 'Madureira', '2027-01-13T19:00:00.000Z', 'finished', 2, 1) RETURNING id`,
      [editionCli],
    );
    matchCli = rows[0].id;
    await insertPrediction(USER_A, matchCli, 2, 1, '2027-01-12T12:00:00Z');

    // Edição 'draft': --edition e --match recusam (exit 1).
    const editionOut = runCliExpectFail(['--edition', editionCli]);
    expect(editionOut).toContain('edicao em preparacao (draft)');
    expect(editionOut).toContain('"ok": false');
    const matchOut = runCliExpectFail(['--match', matchCli]);
    expect(matchOut).toContain('edicao em preparacao (draft)');
    expect(await countScoring(matchCli)).toBe(0);

    // Abertura: o CLI apura normalmente.
    expect((await openEditionWithRetry(editionCli)).ok).toBe(true);
    const out = runCli(['--match', matchCli]);
    const summary = JSON.parse(out) as Record<string, unknown>;
    expect(summary.ok).toBe(true);
    expect(summary.predictions_scored).toBe(1);
    expect(summary.points_awarded).toBe(10);
    expect(await closeBolaoEdition(pool, editionCli)).toMatchObject({ ok: true });
  });
});
