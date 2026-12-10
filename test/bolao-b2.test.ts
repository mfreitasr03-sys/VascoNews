// bolao-b2.test.ts — jogos e resultados via API-Football (etapa B2,
// migration 013). Teste REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b0.test.ts e test/bolao-b1.test.ts). Se o banco
// não estiver acessível, o bloco de integração é pulado com aviso;
// os testes unitários (cliente, parsing, cobertura) rodam sempre.
//
// O que é pinado aqui:
//   (a) cliente: header x-apisports-key + base URL + parâmetros;
//   (b) cliente: `errors` da API e HTTP não-OK viram ApiFootballError;
//   (c) cliente: teto diário (100/dia) — acima dele, lança
//       ApiFootballBudgetExhausted ANTES de chamar a API;
//   (d) cliente: header x-ratelimit-requests-remaining da API vira a
//       contagem autoritativa de uso;
//   (e) rodadas: "Taça Guanabara - N" → N; mata-mata sem número
//       ("Semi-finals", "Final") → max+1, +2... na ordem do apito;
//   (f) gols: normal e pênalti contam; gol contra NÃO conta; cartão
//       não é gol; evento de time desconhecido é ignorado;
//   (g) check-coverage: com fake, veredito ok (liga + jogos 2027 +
//       estreia + eventos com autor + lineups); sem liga, não-ok;
//   (h) sem chave, createApiFootballClient lança ApiFootballNotConfigured;
//   (i) migration 013 aplica 2x e cria colunas + índice UNIQUE +
//       CHECK de goals_scored (com retry em deadlock de DDL — ver
//       applySqlWithRetry: arquivos de teste aplicam as migrations
//       em paralelo e duas sessões de DDL travam por ordem de locks);
//   (j) sync com fake: preenche edição, jogos, resultado oficial
//       (Vasco 2 x 1 Madureira), autores dos gols e jogadores do jogo
//       próximo — e NÃO carrega jogadores do jogo fora da janela;
//   (k) sync idempotente: 2ª rodada não re-busca eventos/lineups e
//       não duplica nada;
//   (l) force: re-busca eventos sem dobrar os gols;
//   (m) liga errada (nome sem "Carioca") → sincronização recusada,
//       sem escrever jogos e sem criar a edição (a guarda roda
//       antes de qualquer escrita);
//   (n) teto esgotado no meio da rodada → para com
//       budget_exhausted=true e resumo parcial;
//   (o) HTTP: POST /bolao/admin/sync 503 sem INGEST_TOKEN, 401 com
//       token errado, 202 + status com resumo (fake), 409 com rodada
//       em curso; sem API_FOOTBALL_KEY, o last_run registra o erro
//       explícito sem escrever nada.
//
// Nenhum teste aqui faz rede real nem usa chave real: o cliente é
// stubado (fetch injetado) ou substituído por fake via
// setBolaoSyncClient. A verificação AO VIVO é o script
// src/bolao/check-coverage.ts (só com a chave em ambiente seguro).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {
  createApiFootballClient,
  ApiFootballBudgetExhausted,
  ApiFootballError,
  ApiFootballNotConfigured,
  resetApiFootballUsageForTests,
  type ApiFootballClient,
  type ApiFootballEvent,
  type ApiFootballFixture,
  type ApiFootballLeagueSearchResult,
  type ApiFootballLineup,
  type ApiFootballUsage,
  type FetchFn,
} from '../src/bolao/api-football.js';
import {
  syncBolaoEdition,
  setBolaoSyncClient,
  parseRoundNumber,
  assignRounds,
  countGoalEvents,
} from '../src/bolao/sync.js';
import { checkApiFootballCoverage } from '../src/bolao/check-coverage.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

// A chave NUNCA existe neste arquivo: os testes usam fake/stub.
// Garante que nenhum teste acidentalmente use uma chave do ambiente.
delete process.env.API_FOOTBALL_KEY;
process.env.INGEST_TOKEN = 'token-falso-teste-b2';

const FIXTURES_DIR = path.resolve(process.cwd(), 'test', 'fixtures');

function loadEnvelope<T>(file: string): T {
  const raw = JSON.parse(readFileSync(path.join(FIXTURES_DIR, file), 'utf8')) as {
    response: T;
  };
  return raw.response;
}

const FIXTURES_2027 = () => loadEnvelope<ApiFootballFixture[]>('api-football-fixtures-2027.json');
const FIXTURES_2026 = () => loadEnvelope<ApiFootballFixture[]>('api-football-fixtures-2026.json');
const EVENTS_100001 = () => loadEnvelope<ApiFootballEvent[]>('api-football-events-100001.json');
const EVENTS_99001 = () => loadEnvelope<ApiFootballEvent[]>('api-football-events-99001.json');
const LINEUPS_100002 = () => loadEnvelope<ApiFootballLineup[]>('api-football-lineups-100002.json');
const LINEUPS_99001 = () => loadEnvelope<ApiFootballLineup[]>('api-football-lineups-99001.json');
const LEAGUES_CARIOCA = () =>
  loadEnvelope<ApiFootballLeagueSearchResult[]>('api-football-leagues-carioca.json');

/** Fake do cliente da API-Football: serve os fixtures e conta chamadas. */
class FakeApiFootballClient implements ApiFootballClient {
  calls = { fixtures: 0, events: 0, lineups: 0, leagues: 0 };
  used = 0;
  constructor(
    private opts: {
      budget?: number;
      fixtures2027?: ApiFootballFixture[];
      fixtures2026?: ApiFootballFixture[];
      /** Quando true, getFixtures devolve liga com nome sem "Carioca". */
      wrongLeague?: boolean;
      /** Quando true, searchLeagues devolve lista vazia. */
      noLeagues?: boolean;
      /** Quando setado, getFixtures aguarda este deferred (teste do 409). */
      fixturesGate?: Promise<void>;
    } = {},
  ) {}

  private charge(): void {
    const budget = this.opts.budget ?? 100;
    if (this.used >= budget) throw new ApiFootballBudgetExhausted(this.used, budget);
    this.used += 1;
  }

  usage(): ApiFootballUsage {
    const limit = this.opts.budget ?? 100;
    return {
      date: '2027-01-13',
      used: this.used,
      limit,
      remaining: Math.max(0, limit - this.used),
      fromHeaders: false,
    };
  }

  async getFixtures(leagueId: number, season: number): Promise<ApiFootballFixture[]> {
    this.charge();
    this.calls.fixtures += 1;
    if (this.opts.fixturesGate) await this.opts.fixturesGate;
    const list = season === 2027
      ? (this.opts.fixtures2027 ?? FIXTURES_2027())
      : (this.opts.fixtures2026 ?? FIXTURES_2026());
    if (!this.opts.wrongLeague) return list;
    return list.map((f) => ({ ...f, league: { ...f.league, id: leagueId, name: 'Paulista - 1', season } }));
  }

  async getFixtureEvents(fixtureId: number): Promise<ApiFootballEvent[]> {
    this.charge();
    this.calls.events += 1;
    if (fixtureId === 100001) return EVENTS_100001();
    if (fixtureId === 99001) return EVENTS_99001();
    return [];
  }

  async getFixtureLineups(fixtureId: number): Promise<ApiFootballLineup[]> {
    this.charge();
    this.calls.lineups += 1;
    if (fixtureId === 100002) return LINEUPS_100002();
    if (fixtureId === 99001) return LINEUPS_99001();
    return [];
  }

  async searchLeagues(): Promise<ApiFootballLeagueSearchResult[]> {
    this.charge();
    this.calls.leagues += 1;
    if (this.opts.noLeagues) return [];
    return LEAGUES_CARIOCA();
  }
}

// ---------------------------------------------------------------------------
// Testes unitários (sem banco)
// ---------------------------------------------------------------------------

describe('bolão B2 — cliente API-Football (sem rede)', () => {
  it('(a) envia x-apisports-key para a base certa, com os parâmetros', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> | undefined }> = [];
    const fetchStub: FetchFn = async (url, init) => {
      seen.push({ url, headers: init?.headers });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ get: 'fixtures', errors: [], results: 0, response: [] }),
      };
    };
    const client = createApiFootballClient({
      key: 'chave-falsa-teste',
      fetchFn: fetchStub,
      minIntervalMs: 0,
    });
    await client.getFixtures(74, 2027);
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe('https://v3.football.api-sports.io/fixtures?league=74&season=2027');
    expect(seen[0].headers?.['x-apisports-key']).toBe('chave-falsa-teste');
    // A chave nunca vai na URL.
    expect(seen[0].url).not.toContain('chave-falsa');
  });

  it('(b) `errors` da API e HTTP não-OK viram ApiFootballError', async () => {
    const withErrors: FetchFn = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        get: 'fixtures',
        errors: { rateLimit: 'You have reached the request limit' },
        results: 0,
        response: [],
      }),
    });
    const clientErrors = createApiFootballClient({
      key: 'chave-falsa-teste',
      fetchFn: withErrors,
      minIntervalMs: 0,
    });
    await expect(clientErrors.getFixtures(74, 2027)).rejects.toBeInstanceOf(ApiFootballError);

    const http403: FetchFn = async () => ({
      ok: false,
      status: 403,
      headers: { get: () => null },
      json: async () => ({}),
    });
    const client403 = createApiFootballClient({
      key: 'chave-falsa-teste',
      fetchFn: http403,
      minIntervalMs: 0,
    });
    await expect(client403.getFixtures(74, 2027)).rejects.toMatchObject({
      status: 403,
    } satisfies Partial<ApiFootballError>);
  });

  it('(c) teto diário: acima do limite, lança antes de chamar a API', async () => {
    resetApiFootballUsageForTests();
    let fetchCalls = 0;
    const fetchStub: FetchFn = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ get: 'fixtures', errors: [], results: 0, response: [] }),
      };
    };
    const client = createApiFootballClient({
      key: 'chave-falsa-teste',
      fetchFn: fetchStub,
      minIntervalMs: 0,
      dailyLimit: 2,
    });
    await client.getFixtures(74, 2027);
    await client.getFixtures(74, 2027);
    expect(fetchCalls).toBe(2);
    await expect(client.getFixtures(74, 2027)).rejects.toBeInstanceOf(ApiFootballBudgetExhausted);
    expect(fetchCalls).toBe(2);
    expect(client.usage().used).toBe(2);
    expect(client.usage().remaining).toBe(0);
    resetApiFootballUsageForTests();
  });

  it('(d) header x-ratelimit-requests-remaining vira a contagem autoritativa', async () => {
    resetApiFootballUsageForTests();
    const fetchStub: FetchFn = async () => ({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name === 'x-ratelimit-requests-remaining' ? '97' : null) },
      json: async () => ({ get: 'fixtures', errors: [], results: 0, response: [] }),
    });
    const client = createApiFootballClient({
      key: 'chave-falsa-teste',
      fetchFn: fetchStub,
      minIntervalMs: 0,
    });
    await client.getFixtures(74, 2027);
    expect(client.usage().remaining).toBe(97);
    expect(client.usage().fromHeaders).toBe(true);
    resetApiFootballUsageForTests();
  });

  it('(h) sem chave, o cliente lança ApiFootballNotConfigured', () => {
    expect(() => createApiFootballClient({ key: '' })).toThrow(ApiFootballNotConfigured);
  });
});

describe('bolão B2 — parsing puro (sem banco)', () => {
  it('(e) rodadas: número do rótulo; mata-mata sem número vira max+1, +2...', () => {
    expect(parseRoundNumber('Taça Guanabara - 1')).toBe(1);
    expect(parseRoundNumber('Taça Guanabara - 11')).toBe(11);
    expect(parseRoundNumber('Final')).toBeNull();
    const fixtures = [
      { fixture: { id: 1, date: '2027-04-10T18:00:00-03:00' }, league: { round: 'Semi-finals' } },
      { fixture: { id: 2, date: '2027-04-17T18:00:00-03:00' }, league: { round: 'Final' } },
      { fixture: { id: 3, date: '2027-01-13T21:00:00-03:00' }, league: { round: 'Taça Guanabara - 1' } },
      { fixture: { id: 4, date: '2027-04-10T21:00:00-03:00' }, league: { round: 'Semi-finals' } },
    ] as unknown as ApiFootballFixture[];
    const rounds = assignRounds(fixtures);
    expect(rounds.get(3)).toBe(1);
    expect(rounds.get(1)).toBe(2);
    expect(rounds.get(4)).toBe(2);
    expect(rounds.get(2)).toBe(3);
  });

  it('(f) gols: normal e pênalti contam; gol contra não; cartão não é gol', () => {
    const events = EVENTS_100001();
    const counted = countGoalEvents(events, 'Vasco da Gama', 'Madureira');
    expect([...counted.values()].sort((a, b) => a.playerName.localeCompare(b.playerName))).toEqual([
      { playerName: 'Luiz Paulo', team: 'away', goals: 1 },
      { playerName: 'Pablo Vegetti', team: 'home', goals: 1 },
      { playerName: 'Philippe Coutinho', team: 'home', goals: 1 },
    ]);
    // Gol contra (João Victor) e evento de time desconhecido (Fantasma) fora.
    expect([...counted.values()].some((c) => c.playerName === 'Joao Victor')).toBe(false);
    expect([...counted.values()].some((c) => c.playerName === 'Fantasma')).toBe(false);
  });
});

describe('bolão B2 — check-coverage com fake (sem rede)', () => {
  it('(g) veredito ok quando liga + jogos 2027 + estreia + eventos + lineups existem', async () => {
    const fake = new FakeApiFootballClient();
    const report = await checkApiFootballCoverage(fake, { leagueId: 74, season: 2027 });
    expect(report.coverage_ok).toBe(true);
    expect(report.league_id_found).toBe(74);
    expect(report.league_name).toBe('Carioca - 1');
    expect(report.requests_used).toBe(5);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(report.checks.find((c) => c.name === 'premiere_vasco_madureira_2027_01_13')?.ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'goal_events_with_scorer')?.ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'lineups_with_players')?.ok).toBe(true);
  });

  it('(g) sem liga encontrada, o veredito é não-ok', async () => {
    const fake = new FakeApiFootballClient({ noLeagues: true });
    const report = await checkApiFootballCoverage(fake, { leagueId: 74, season: 2027 });
    expect(report.coverage_ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'league_found')?.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Testes de integração (Postgres real + HTTP)
// ---------------------------------------------------------------------------

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b2.test: Postgres indisponivel (${String(err)}); testes pulados`);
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

// Aplica um arquivo SQL com retry nas corridas CONHECIDAS de DDL
// entre arquivos de teste (que aplicam as migrations em paralelo):
//   - 'pg_type_typname_nsp_index' (mesmo retry de bolao-b0/b1);
//   - deadlock (40P01): duas sessões aplicando DDL nas mesmas
//     tabelas travam por ordem de locks — o Postgres aborta uma e
//     o retry reaplica (idempotente). Visto na migration 013 na
//     suite completa (test (i): "deadlock detected").
async function applySqlWithRetry(pool: pg.Pool, sql: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await pool.query(sql);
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

const EDITION_NAME = 'BOLAO-B2-TESTE Carioca';
const EDITION_SEASON = '2099';
const NOW = new Date('2027-01-13T12:00:00.000Z');

function syncOpts(fake: FakeApiFootballClient, extra: Record<string, unknown> = {}) {
  return {
    client: fake,
    editionName: EDITION_NAME,
    seasonLabel: EDITION_SEASON,
    leagueId: 74,
    season: 2027,
    playersWindowDays: 7,
    now: NOW,
    ...extra,
  };
}

function expectSyncOk(summary: { ok: boolean; error?: string }): void {
  // Expõe o erro da rodada na falha (sem ele, um ok=false na suite
  // completa — ex.: deadlock transitório com o DDL de outro arquivo
  // de teste — não diz o motivo).
  if (!summary.ok) throw new Error(`sync falhou: ${summary.error ?? 'sem erro registrado'}`);
  expect(summary.ok).toBe(true);
}

describe.skipIf(!dbAvailable)('bolão B2 — sync + HTTP (Postgres real)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);
    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();
  });

  afterAll(async () => {
    await pool.query('DELETE FROM bolao_editions WHERE name LIKE $1', ['BOLAO-B2-TESTE%']);
    setBolaoSyncClient(null);
    await pool.end();
  });

  it('(i) migration 013 aplica 2x e cria colunas + índice UNIQUE + CHECK', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '013_bolao_api_football.sql'),
      'utf8',
    );
    await applySqlWithRetry(pool, sql);
    await applySqlWithRetry(pool, sql);
    const cols = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name IN ('bolao_editions', 'bolao_matches', 'bolao_match_players')
          AND column_name IN ('api_league_id', 'api_season', 'api_fixture_id',
                              'result_synced_at', 'goals_scored')
        ORDER BY table_name, column_name`,
    );
    expect(cols.rows).toEqual([
      { table_name: 'bolao_editions', column_name: 'api_league_id' },
      { table_name: 'bolao_editions', column_name: 'api_season' },
      { table_name: 'bolao_match_players', column_name: 'goals_scored' },
      { table_name: 'bolao_matches', column_name: 'api_fixture_id' },
      { table_name: 'bolao_matches', column_name: 'result_synced_at' },
    ]);
    const idx = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM pg_indexes
        WHERE tablename = 'bolao_matches'
          AND indexname = 'idx_bolao_matches_edition_api_fixture'`,
    );
    expect(Number(idx.rows[0].n)).toBe(1);
    const chk = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.conname = 'bolao_match_players_goals_scored_chk'
          AND t.relname = 'bolao_match_players'`,
    );
    expect(Number(chk.rows[0].n)).toBe(1);
  });

  it('(j) sync preenche edição, jogos, resultado, goleadores e jogadores próximos', async () => {
    const fake = new FakeApiFootballClient();
    const summary = await syncBolaoEdition(pool, syncOpts(fake));
    expectSyncOk(summary);
    expect(summary.edition_name).toBe(EDITION_NAME);
    expect(summary.fixtures_fetched).toBe(3);
    expect(summary.matches_upserted).toBe(3);
    expect(summary.results_recorded).toBe(1);
    expect(summary.scorers_recorded).toBe(3);
    expect(summary.players_added).toBe(32);
    // 1 (fixtures) + 1 (events) + 1 (lineups) = 3 requisições.
    expect(summary.requests_used).toBe(3);

    const edition = await pool.query<{ id: string; api_league_id: number; api_season: number }>(
      'SELECT id, api_league_id, api_season FROM bolao_editions WHERE name = $1 AND season = $2',
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(edition.rows.length).toBe(1);
    expect(edition.rows[0].api_league_id).toBe(74);
    expect(edition.rows[0].api_season).toBe(2027);
    const editionId = edition.rows[0].id;

    const matches = await pool.query<{
      home_team: string;
      away_team: string;
      status: string;
      home_score: number | null;
      away_score: number | null;
      result_source: string | null;
      result_synced_at: string | null;
      api_fixture_id: number;
      round: number;
    }>(
      `SELECT home_team, away_team, status, home_score, away_score,
              result_source, result_synced_at, api_fixture_id, round
         FROM bolao_matches WHERE edition_id = $1 ORDER BY kickoff_at`,
      [editionId],
    );
    expect(matches.rows.length).toBe(3);
    const vasco = matches.rows[0];
    expect(vasco.home_team).toBe('Vasco da Gama');
    expect(vasco.away_team).toBe('Madureira');
    expect(vasco.status).toBe('finished');
    expect(vasco.home_score).toBe(2);
    expect(vasco.away_score).toBe(1);
    expect(vasco.result_source).toBe('api-football');
    expect(vasco.result_synced_at).toBeTruthy();
    expect(vasco.api_fixture_id).toBe(100001);
    expect(vasco.round).toBe(1);
    expect(matches.rows[1].status).toBe('scheduled');
    expect(matches.rows[1].round).toBe(2);
    expect(matches.rows[2].round).toBe(6);

    const scorers = await pool.query<{ player_name: string; team: string; goals_scored: number }>(
      `SELECT p.player_name, p.team, p.goals_scored FROM bolao_match_players p
        JOIN bolao_matches m ON m.id = p.match_id
        WHERE m.edition_id = $1 AND p.goals_scored > 0
        ORDER BY p.player_name`,
      [editionId],
    );
    expect(scorers.rows).toEqual([
      { player_name: 'Luiz Paulo', team: 'away', goals_scored: 1 },
      { player_name: 'Pablo Vegetti', team: 'home', goals_scored: 1 },
      { player_name: 'Philippe Coutinho', team: 'home', goals_scored: 1 },
    ]);
    // Gol contra (João Victor) não virou jogador com gol.
    const ownGoal = await pool.query(
      `SELECT COUNT(*) AS n FROM bolao_match_players p
        JOIN bolao_matches m ON m.id = p.match_id
        WHERE m.edition_id = $1 AND p.player_name = 'Joao Victor' AND p.goals_scored > 0`,
      [editionId],
    );
    expect(Number(ownGoal.rows[0].n)).toBe(0);

    // Jogadores: 32 no Flamengo x Boavista (próximo, na janela de 7
    // dias), 0 no Botafogo x Sampaio (20/02, fora da janela).
    const players = await pool.query<{ match_api_id: number; n: string }>(
      `SELECT m.api_fixture_id AS match_api_id, COUNT(*)::text AS n
         FROM bolao_match_players p JOIN bolao_matches m ON m.id = p.match_id
        WHERE m.edition_id = $1 GROUP BY m.api_fixture_id ORDER BY m.api_fixture_id`,
      [editionId],
    );
    expect(players.rows).toEqual([
      { match_api_id: 100001, n: '3' },
      { match_api_id: 100002, n: '32' },
    ]);
  });

  it('(k) sync idempotente: 2ª rodada não re-busca eventos/lineups nem duplica', async () => {
    const fake = new FakeApiFootballClient();
    const first = await syncBolaoEdition(pool, syncOpts(fake));
    expectSyncOk(first);
    const callsAfterFirst = { ...fake.calls };
    const second = await syncBolaoEdition(pool, syncOpts(fake));
    expectSyncOk(second);
    expect(second.fixtures_fetched).toBe(3);
    expect(second.matches_upserted).toBe(3);
    expect(second.results_recorded).toBe(0);
    expect(second.scorers_recorded).toBe(0);
    expect(second.players_added).toBe(0);
    // Só a lista de jogos foi buscada de novo (+1); eventos e
    // lineups não foram re-buscados.
    expect(fake.calls.fixtures).toBe(callsAfterFirst.fixtures + 1);
    expect(fake.calls.events).toBe(callsAfterFirst.events);
    expect(fake.calls.lineups).toBe(callsAfterFirst.lineups);
    const counts = await pool.query<{ matches: string; players: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM bolao_matches m
           JOIN bolao_editions e ON e.id = m.edition_id
          WHERE e.name = $1 AND e.season = $2) AS matches,
         (SELECT COUNT(*)::text FROM bolao_match_players p
           JOIN bolao_matches m ON m.id = p.match_id
           JOIN bolao_editions e ON e.id = m.edition_id
          WHERE e.name = $1 AND e.season = $2) AS players`,
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(counts.rows[0]).toEqual({ matches: '3', players: '35' });
  });

  it('(l) force: re-busca eventos sem dobrar os gols', async () => {
    const fake = new FakeApiFootballClient();
    await syncBolaoEdition(pool, syncOpts(fake));
    const eventsBefore = fake.calls.events;
    const forced = await syncBolaoEdition(pool, syncOpts(fake, { force: true }));
    expectSyncOk(forced);
    expect(forced.results_recorded).toBe(1);
    expect(fake.calls.events).toBe(eventsBefore + 1);
    const goals = await pool.query<{ player_name: string; goals_scored: number }>(
      `SELECT p.player_name, p.goals_scored FROM bolao_match_players p
        JOIN bolao_matches m ON m.id = p.match_id
        JOIN bolao_editions e ON e.id = m.edition_id
        WHERE e.name = $1 AND e.season = $2 AND p.goals_scored > 0
        ORDER BY p.player_name`,
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(goals.rows).toEqual([
      { player_name: 'Luiz Paulo', goals_scored: 1 },
      { player_name: 'Pablo Vegetti', goals_scored: 1 },
      { player_name: 'Philippe Coutinho', goals_scored: 1 },
    ]);
  });

  it('(m) liga errada: sincronização recusada sem escrever nada (nem criar a edição)', async () => {
    const fake = new FakeApiFootballClient({ wrongLeague: true });
    const summary = await syncBolaoEdition(
      pool,
      syncOpts(fake, { editionName: 'BOLAO-B2-TESTE Liga Errada' }),
    );
    expect(summary.ok).toBe(false);
    expect(summary.error).toMatch(/nao e o Carioca/);
    expect(summary.matches_upserted).toBe(0);
    // A guarda "Carioca" roda antes de qualquer escrita: nem a
    // edição pode ter sido criada.
    const editions = await pool.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM bolao_editions WHERE name = $1',
      ['BOLAO-B2-TESTE Liga Errada'],
    );
    expect(Number(editions.rows[0].n)).toBe(0);
    const matches = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
        WHERE e.name = $1`,
      ['BOLAO-B2-TESTE Liga Errada'],
    );
    expect(Number(matches.rows[0].n)).toBe(0);
  });

  it('(n) teto esgotado: para com budget_exhausted=true e resumo parcial', async () => {
    const fake = new FakeApiFootballClient({ budget: 1 });
    const summary = await syncBolaoEdition(
      pool,
      syncOpts(fake, { editionName: 'BOLAO-B2-TESTE Teto' }),
    );
    expect(summary.ok).toBe(false);
    expect(summary.budget_exhausted).toBe(true);
    // A lista de jogos (1 requisição) coube no teto; os eventos não.
    expect(summary.fixtures_fetched).toBe(3);
    expect(summary.matches_upserted).toBe(3);
    expect(summary.results_recorded).toBe(0);
  });

  it('(o) HTTP: 503/401/202/409 + status; sem chave, erro explícito no last_run', async () => {
    const tokenHeaders = { authorization: 'Bearer token-falso-teste-b2' };
    // 503 sem INGEST_TOKEN configurado.
    const savedToken = process.env.INGEST_TOKEN;
    delete process.env.INGEST_TOKEN;
    const noConfig = await app.inject({ method: 'POST', url: '/bolao/admin/sync', payload: {} });
    expect(noConfig.statusCode).toBe(503);
    const noConfigStatus = await app.inject({ method: 'GET', url: '/bolao/admin/sync/status' });
    expect(noConfigStatus.statusCode).toBe(503);
    process.env.INGEST_TOKEN = savedToken;
    // 401 com token errado; 401 no status sem token.
    const wrong = await app.inject({
      method: 'POST', url: '/bolao/admin/sync',
      headers: { authorization: 'Bearer token-errado' }, payload: {},
    });
    expect(wrong.statusCode).toBe(401);
    const statusNoToken = await app.inject({ method: 'GET', url: '/bolao/admin/sync/status' });
    expect(statusNoToken.statusCode).toBe(401);

    // Edição própria do teste HTTP (a sincronização usa o `now` real,
    // 2026-12-09: os jogos de 2027 estão fora da janela de 7 dias,
    // então players_added é 0 — só o resultado é registrado).
    const edition = await pool.query<{ id: string }>(
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-B2-TESTE HTTP', '2099', 'draft') RETURNING id`,
      [],
    );
    const editionId = edition.rows[0].id;

    // 409: segunda chamada enquanto a rodada está em curso (fake com
    // trava em getFixtures, liberada depois do 409).
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const slowFake = new FakeApiFootballClient({ fixturesGate: gate });
    setBolaoSyncClient(slowFake);
    const first = await app.inject({
      method: 'POST', url: '/bolao/admin/sync',
      headers: tokenHeaders, payload: { edition_id: editionId },
    });
    expect(first.statusCode).toBe(202);
    expect((first.json() as Record<string, unknown>).run_id).toBeTruthy();
    const concurrent = await app.inject({
      method: 'POST', url: '/bolao/admin/sync',
      headers: tokenHeaders, payload: { edition_id: editionId },
    });
    expect(concurrent.statusCode).toBe(409);
    releaseGate();

    // Poll do status até a rodada terminar.
    let lastRun: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      const res = await app.inject({
        method: 'GET', url: `/bolao/admin/sync/status?edition_id=${editionId}`,
        headers: tokenHeaders,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        running: unknown;
        last_run: Record<string, unknown> | null;
        sync_status: Record<string, unknown>;
      };
      if (!body.running && body.last_run) {
        lastRun = body.last_run;
        expect(body.sync_status.matches_total).toBe(3);
        expect(body.sync_status.matches_finished).toBe(1);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(lastRun).toBeTruthy();
    expect(lastRun?.ok).toBe(true);
    expect(lastRun?.results_recorded).toBe(1);
    expect(lastRun?.matches_upserted).toBe(3);
    setBolaoSyncClient(null);

    // Sem API_FOOTBALL_KEY (nem fake): 202 aceito, mas o last_run
    // registra o erro explícito e nada é escrito.
    const edition2 = await pool.query<{ id: string }>(
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-B2-TESTE HTTP Sem Chave', '2099', 'draft') RETURNING id`,
      [],
    );
    const edition2Id = edition2.rows[0].id;
    const accepted = await app.inject({
      method: 'POST', url: '/bolao/admin/sync',
      headers: tokenHeaders, payload: { edition_id: edition2Id },
    });
    expect(accepted.statusCode).toBe(202);
    let lastRun2: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      const res = await app.inject({
        method: 'GET', url: `/bolao/admin/sync/status?edition_id=${edition2Id}`,
        headers: tokenHeaders,
      });
      const body = res.json() as {
        running: unknown;
        last_run: Record<string, unknown> | null;
      };
      if (!body.running && body.last_run) {
        lastRun2 = body.last_run;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(lastRun2).toBeTruthy();
    expect(lastRun2?.ok).toBe(false);
    expect(String(lastRun2?.error ?? '')).toMatch(/API_FOOTBALL_KEY/);
    const matches2 = await pool.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM bolao_matches WHERE edition_id = $1',
      [edition2Id],
    );
    expect(Number(matches2.rows[0].n)).toBe(0);
  });
});
