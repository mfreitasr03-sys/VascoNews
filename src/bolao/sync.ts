// bolao/sync.ts — sincronização de jogos/resultados do Bolão via
// API-Football (etapa B2, decisão D2 de Marlon).
//
// O que a rodada faz (sempre NESTA ordem, idempotente — rodar duas
// vezes não duplica nada):
//   1. Busca a lista de jogos (1 requisição: /fixtures?league&
//      season) e confere que o league.name devolvido contém
//      "Carioca" — se o league id configurado estiver errado, a
//      sincronização RECUSA escrever qualquer coisa (nada de
//      importar o campeonato errado para dentro do bolão). Esta
//      guarda roda ANTES de qualquer escrita: a edição só é
//      resolvida/criada depois que a liga passa na guarda.
//   2. Resolve a edição (Campeonato Carioca 2027 por padrão, via
//      env BOLAO_API_FOOTBALL_LEAGUE_ID / BOLAO_API_FOOTBALL_SEASON
//      / BOLAO_EDITION_NAME): cria se não existir, com
//      api_league_id/api_season da migration 013.
//   3. Upsert dos jogos por (edition_id, api_fixture_id) (UNIQUE,
//      mas ainda 'scheduled' no banco vai para a fase 4; jogo
//      cancelado na API vira 'cancelled' (só se ainda 'scheduled').
//   4. Resultados (1 requisição por jogo encerrado SEM resultado
//      sincronizado: /fixtures/events): placar oficial, status
//      'finished', result_source='api-football', result_synced_at.
//      Os autores dos gols (type=Goal) viram/atualizam linhas em
//      bolao_match_players com goals_scored — gol contra NÃO conta
//      (detail 'Own Goal'), pênalti convertido CONTA (detail
//      'Penalty'). Sem autores de gol confiáveis não há apuração do
//      bônus de 5 pontos (D3) — por isso a cobertura de eventos é
//      confirmada ao vivo antes da 1ª sincronização real (ver
//      src/bolao/check-coverage.ts).
//   5. Jogadores (1 requisição por jogo próximo SEM jogadores:
//      /fixtures/lineups): escalação + reservas dos dois times dos
//      jogos com apito nos próximos N dias (padrão 7, env
//      BOLAO_PLAYERS_WINDOW_DAYS) — é a lista que o usuário vê
//      para o palpite de goleador (B3).
//
// Orçamento (plano gratuito, 100/dia): 1 (lista) + 1 por jogo
// encerrado sem resultado + 1 por jogo próximo sem jogadores.
// Dia típico de rodada (6 jogos): ~13 requisições. Dia sem jogos:
// 1. Ao esgotar o teto, a rodada PARA com budget_exhausted=true e
// devolve o resumo parcial — nunca escreve dado parcial como se
// fosse completo. Sem polling, sem placar ao vivo.
//
// Concorrência: o endpoint POST /bolao/admin/sync guarda a rodada
// em curso em memória (409 se já houver uma); entre processos a
// sincronização é segura porque todos os writes são upserts por
// (edition_id, api_fixture_id) / (match_id, player_name) — duas
// rodadas simultâneas convergem para o mesmo estado.

import type pg from 'pg';
import {
  createApiFootballClient,
  type ApiFootballClient,
  type ApiFootballEvent,
  type ApiFootballFixture,
  type ApiFootballUsage,
  ApiFootballBudgetExhausted,
  ApiFootballNotConfigured,
} from './api-football.js';

export const BOLAO_DEFAULT_LEAGUE_ID = 74;
export const BOLAO_DEFAULT_SEASON = 2027;
export const BOLAO_DEFAULT_EDITION_NAME = 'Campeonato Carioca';
export const BOLAO_DEFAULT_SEASON_LABEL = '2027';
export const BOLAO_DEFAULT_PLAYERS_WINDOW_DAYS = 7;

/** Status de jogo na API que contam como encerrado (com placar final). */
export const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN']);
/** Status de jogo na API que contam como cancelado. */
export const CANCELLED_STATUSES = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']);

export class BolaoLeagueMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BolaoLeagueMismatchError';
  }
}

export interface BolaoSyncOptions {
  /** Id da edição no banco (UUID). Sem ele, resolve por nome+temporada. */
  editionId?: string;
  leagueId?: number;
  season?: number;
  editionName?: string;
  seasonLabel?: string;
  /** Janela (dias) para carregar jogadores dos jogos próximos. Padrão 7. */
  playersWindowDays?: number;
  /** Re-busca eventos de jogos já sincronizados. Padrão false. */
  force?: boolean;
  /** Cliente injetado (testes usam fake). Sem ele, o cliente real. */
  client?: ApiFootballClient;
  /** "Agora" injetado (testes). Padrão new Date(). */
  now?: Date;
}

export interface BolaoSyncSummary {
  ok: boolean;
  edition_id: string;
  edition_name: string;
  season: string;
  league_id: number;
  league_name: string | null;
  fixtures_fetched: number;
  matches_upserted: number;
  results_recorded: number;
  scorers_recorded: number;
  players_added: number;
  requests_used: number;
  requests_remaining: number;
  budget_exhausted: boolean;
  started_at: string;
  finished_at: string;
  error?: string;
}

export interface BolaoSyncStatus {
  edition_id: string | null;
  edition_name: string | null;
  season: string | null;
  api_league_id: number | null;
  api_season: number | null;
  matches_total: number;
  matches_scheduled: number;
  matches_finished: number;
  matches_cancelled: number;
  matches_with_result: number;
  players_total: number;
  scorers_total: number;
  last_result_synced_at: string | null;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveBolaoSyncConfig(opts: BolaoSyncOptions = {}): Required<
  Omit<BolaoSyncOptions, 'editionId' | 'client' | 'now' | 'force'>
> & { editionId?: string; force: boolean } {
  return {
    editionId: opts.editionId,
    leagueId: opts.leagueId ?? envInt('BOLAO_API_FOOTBALL_LEAGUE_ID', BOLAO_DEFAULT_LEAGUE_ID),
    season: opts.season ?? envInt('BOLAO_API_FOOTBALL_SEASON', BOLAO_DEFAULT_SEASON),
    editionName: opts.editionName ?? process.env.BOLAO_EDITION_NAME ?? BOLAO_DEFAULT_EDITION_NAME,
    seasonLabel:
      opts.seasonLabel ?? process.env.BOLAO_SEASON_LABEL ?? BOLAO_DEFAULT_SEASON_LABEL,
    playersWindowDays:
      opts.playersWindowDays ??
      envInt('BOLAO_PLAYERS_WINDOW_DAYS', BOLAO_DEFAULT_PLAYERS_WINDOW_DAYS),
    force: opts.force ?? false,
  };
}

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify(obj));
}

/** Normaliza nome de time para comparar evento ↔ jogo (mesma fonte, mas sem surpresa). */
function normalizeTeamName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extrai o número da rodada de "Taça Guanabara - 1" → 1; null se não houver número. */
export function parseRoundNumber(roundLabel: string): number | null {
  const m = roundLabel.match(/(\d+)\s*$/);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/**
 * Atribui o número da rodada (INT, >= 1) a cada jogo. Rodadas com
 * número no rótulo ("Taça Guanabara - 1") usam o número; rodadas de
 * mata-mata sem número ("Semi-finals", "Final") recebem
 * maxNumérico+1, +2... na ordem do apito — determinístico e sem
 * assumir quantas rodadas tem o campeonato.
 */
export function assignRounds(
  fixtures: ApiFootballFixture[],
): Map<number, number> {
  const parsed = new Map<number, number | null>();
  let maxNumeric = 0;
  for (const f of fixtures) {
    const n = parseRoundNumber(f.league.round);
    parsed.set(f.fixture.id, n);
    if (n !== null && n > maxNumeric) maxNumeric = n;
  }
  const unnamed = fixtures
    .filter((f) => parsed.get(f.fixture.id) === null)
    .sort((a, b) => {
      const byKickoff =
        new Date(a.fixture.date).getTime() - new Date(b.fixture.date).getTime();
      if (byKickoff !== 0) return byKickoff;
      return a.fixture.id - b.fixture.id;
    });
  const rounds = new Map<number, number>();
  for (const f of fixtures) {
    const n = parsed.get(f.fixture.id);
    if (n !== null && n !== undefined) rounds.set(f.fixture.id, n);
  }
  const labelRound = new Map<string, number>();
  let next = maxNumeric + 1;
  for (const f of unnamed) {
    const label = f.league.round;
    if (!labelRound.has(label)) labelRound.set(label, next++);
    rounds.set(f.fixture.id, labelRound.get(label) as number);
  }
  return rounds;
}

/** Conta os gols válidos por jogador (nome normalizado) e lado ('home'|'away'). */
export function countGoalEvents(
  events: ApiFootballEvent[],
  homeTeamName: string,
  awayTeamName: string,
): Map<string, { playerName: string; team: 'home' | 'away'; goals: number }> {
  const home = normalizeTeamName(homeTeamName);
  const away = normalizeTeamName(awayTeamName);
  const counted = new Map<string, { playerName: string; team: 'home' | 'away'; goals: number }>();
  for (const ev of events) {
    // Só gol válido: gol contra não conta para o bônus de goleador
    // (D3) e pênalti perdido não é gol. Pênalti convertido conta.
    if (ev.type !== 'Goal') continue;
    if (ev.detail === 'Own Goal' || ev.detail === 'Missed Penalty') continue;
    const playerName = (ev.player?.name ?? '').trim();
    if (!playerName) continue;
    const teamNorm = normalizeTeamName(ev.team?.name ?? '');
    let team: 'home' | 'away' | null = null;
    if (teamNorm === home) team = 'home';
    else if (teamNorm === away) team = 'away';
    else {
      log({ msg: 'bolao_sync_event_team_unknown', team: ev.team?.name, player: playerName });
      continue;
    }
    const key = `${team}:${playerName.toLowerCase()}`;
    const prev = counted.get(key);
    if (prev) prev.goals += 1;
    else counted.set(key, { playerName, team, goals: 1 });
  }
  return counted;
}

interface MatchRow {
  id: string;
  api_fixture_id: number | null;
  status: string;
  home_team: string;
  away_team: string;
  kickoff_at: string;
  result_synced_at: string | null;
}

async function resolveEdition(
  pool: pg.Pool,
  cfg: ReturnType<typeof resolveBolaoSyncConfig>,
): Promise<{ id: string; name: string; season: string }> {
  if (cfg.editionId) {
    const { rows } = await pool.query<{ id: string; name: string; season: string; api_league_id: number | null; api_season: number | null }>(
      'SELECT id, name, season, api_league_id, api_season FROM bolao_editions WHERE id = $1',
      [cfg.editionId],
    );
    if (!rows[0]) throw new Error(`edicao nao encontrada: ${cfg.editionId}`);
    const row = rows[0];
    if (row.api_league_id !== null && row.api_league_id !== cfg.leagueId) {
      throw new Error(
        `edicao ${cfg.editionId} ja esta ligada a outra liga da API (api_league_id=${row.api_league_id}, esperado ${cfg.leagueId})`,
      );
    }
    if (row.api_season !== null && row.api_season !== cfg.season) {
      throw new Error(
        `edicao ${cfg.editionId} ja esta ligada a outra temporada da API (api_season=${row.api_season}, esperado ${cfg.season})`,
      );
    }
    await pool.query(
      'UPDATE bolao_editions SET api_league_id = $2, api_season = $3 WHERE id = $1',
      [cfg.editionId, cfg.leagueId, cfg.season],
    );
    return { id: row.id, name: row.name, season: row.season };
  }
  const { rows } = await pool.query<{ id: string; name: string; season: string; api_league_id: number | null; api_season: number | null }>(
    'SELECT id, name, season, api_league_id, api_season FROM bolao_editions WHERE name = $1 AND season = $2',
    [cfg.editionName, cfg.seasonLabel],
  );
  if (rows[0]) {
    const row = rows[0];
    if (row.api_league_id !== null && row.api_league_id !== cfg.leagueId) {
      throw new Error(
        `edicao ${cfg.editionName} ${cfg.seasonLabel} ja esta ligada a outra liga da API (api_league_id=${row.api_league_id}, esperado ${cfg.leagueId})`,
      );
    }
    await pool.query(
      'UPDATE bolao_editions SET api_league_id = $2, api_season = $3 WHERE id = $1',
      [row.id, cfg.leagueId, cfg.season],
    );
    return { id: row.id, name: row.name, season: row.season };
  }
  const created = await pool.query<{ id: string; name: string; season: string }>(
    `INSERT INTO bolao_editions (name, season, status, api_league_id, api_season)
     VALUES ($1, $2, 'draft', $3, $4) RETURNING id, name, season`,
    [cfg.editionName, cfg.seasonLabel, cfg.leagueId, cfg.season],
  );
  return created.rows[0];
}

function usageOf(client: ApiFootballClient): ApiFootballUsage {
  return client.usage();
}

// Cliente injetável em nível de módulo (mesmo padrão do
// setAuthVerifier da B1): os testes HTTP injetam um fake aqui para a
// rodada disparada pelo POST /bolao/admin/sync não precisar da chave
// real nem de rede. null restaura o cliente real (padrão).
let customClient: ApiFootballClient | null = null;

/** Injeta um cliente da API-Football (testes). null restaura o padrão. */
export function setBolaoSyncClient(client: ApiFootballClient | null): void {
  customClient = client;
}

export async function syncBolaoEdition(
  pool: pg.Pool,
  opts: BolaoSyncOptions = {},
): Promise<BolaoSyncSummary> {
  const cfg = resolveBolaoSyncConfig(opts);
  const now = opts.now ?? new Date();
  const startedAt = new Date().toISOString();
  const client = opts.client ?? customClient ?? createApiFootballClient();
  const summary: BolaoSyncSummary = {
    ok: false,
    edition_id: '',
    edition_name: cfg.editionName,
    season: cfg.seasonLabel,
    league_id: cfg.leagueId,
    league_name: null,
    fixtures_fetched: 0,
    matches_upserted: 0,
    results_recorded: 0,
    scorers_recorded: 0,
    players_added: 0,
    requests_used: 0,
    requests_remaining: 0,
    budget_exhausted: false,
    started_at: startedAt,
    finished_at: startedAt,
  };
  const finish = (error?: string): BolaoSyncSummary => {
    const usage = usageOf(client);
    summary.requests_used = usage.used;
    summary.requests_remaining = usage.remaining;
    summary.finished_at = new Date().toISOString();
    if (error) summary.error = error;
    summary.ok = !error && !summary.budget_exhausted;
    log({ msg: 'bolao_sync_done', ...summary });
    return summary;
  };

  try {
    // Fase 1 — lista de jogos (1 requisição) + guarda "Carioca",
    // ANTES de qualquer escrita: se a liga devolvida não for o
    // Carioca, a sincronização é recusada sem criar/atualizar a
    // edição e sem escrever nenhum jogo.
    const fixtures = await client.getFixtures(cfg.leagueId, cfg.season);
    summary.fixtures_fetched = fixtures.length;
    if (fixtures.length === 0) {
      return finish('a API nao devolveu nenhum jogo para esta liga/temporada');
    }
    // Defesa contra league id errado: o nome da liga devolvido tem
    // que conter "Carioca". Sem isso, um id trocado importaria outro
    // campeonato inteiro para dentro do bolão.
    const leagueNames = new Set(fixtures.map((f) => f.league.name));
    summary.league_name = fixtures[0].league.name;
    for (const name of leagueNames) {
      if (!name.toLowerCase().includes('carioca')) {
        throw new BolaoLeagueMismatchError(
          `a liga devolvida pela API nao e o Carioca (league.name=${name}, league_id=${cfg.leagueId}); sincronizacao recusada`,
        );
      }
    }
    for (const f of fixtures) {
      if (f.league.id !== cfg.leagueId || f.league.season !== cfg.season) {
        throw new BolaoLeagueMismatchError(
          `a API devolveu jogo de outra liga/temporada (league_id=${f.league.id}, season=${f.league.season}, esperados ${cfg.leagueId}/${cfg.season}); sincronizacao recusada`,
        );
      }
    }

    // Fase 2 — resolve a edição (só agora, com a liga já validada).
    const edition = await resolveEdition(pool, cfg);
    summary.edition_id = edition.id;
    summary.edition_name = edition.name;
    summary.season = edition.season;

    // Fase 3 — upsert dos jogos por (edition_id, api_fixture_id).
    const rounds = assignRounds(fixtures);
    const byFixtureId = new Map<number, ApiFootballFixture>();
    for (const f of fixtures) byFixtureId.set(f.fixture.id, f);
    for (const f of fixtures) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at, api_fixture_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (edition_id, api_fixture_id) DO UPDATE SET
           round = EXCLUDED.round,
           home_team = EXCLUDED.home_team,
           away_team = EXCLUDED.away_team,
           kickoff_at = EXCLUDED.kickoff_at
         RETURNING id`,
        [
          edition.id,
          rounds.get(f.fixture.id) ?? 1,
          f.teams.home.name,
          f.teams.away.name,
          f.fixture.date,
          f.fixture.id,
        ],
      );
      void rows;
      summary.matches_upserted += 1;
    }

    // Fase 4 — resultados dos jogos encerrados sem resultado
    // sincronizado (1 requisição de eventos por jogo).
    const { rows: matches } = await pool.query<MatchRow>(
      `SELECT id, api_fixture_id, status, home_team, away_team, kickoff_at, result_synced_at
         FROM bolao_matches WHERE edition_id = $1 AND api_fixture_id IS NOT NULL`,
      [edition.id],
    );
    for (const match of matches) {
      const fixture = byFixtureId.get(match.api_fixture_id as number);
      if (!fixture) continue;
      const short = fixture.fixture.status.short;
      if (CANCELLED_STATUSES.has(short)) {
        if (match.status === 'scheduled') {
          await pool.query("UPDATE bolao_matches SET status = 'cancelled' WHERE id = $1", [match.id]);
        }
        continue;
      }
      if (!FINISHED_STATUSES.has(short)) continue;
      if (match.status === 'finished' && match.result_synced_at && !cfg.force) continue;
      if (fixture.goals.home === null || fixture.goals.away === null) {
        log({
          msg: 'bolao_sync_finished_without_score',
          fixture_id: match.api_fixture_id,
          status: short,
        });
        continue;
      }
      let events: ApiFootballEvent[];
      try {
        events = await client.getFixtureEvents(match.api_fixture_id as number);
      } catch (err) {
        if (err instanceof ApiFootballBudgetExhausted) {
          summary.budget_exhausted = true;
          return finish();
        }
        throw err;
      }
      // Zera os gols antes de reaplicar (re-sincronização/force não
      // soma os gols duas vezes).
      await pool.query('UPDATE bolao_match_players SET goals_scored = 0 WHERE match_id = $1', [match.id]);
      const scorers = countGoalEvents(events, match.home_team, match.away_team);
      for (const scorer of scorers.values()) {
        await pool.query(
          `INSERT INTO bolao_match_players (match_id, player_name, team, goals_scored)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (match_id, player_name) DO UPDATE SET
             goals_scored = EXCLUDED.goals_scored,
             team = EXCLUDED.team`,
          [match.id, scorer.playerName, scorer.team, scorer.goals],
        );
        summary.scorers_recorded += 1;
      }
      await pool.query(
        `UPDATE bolao_matches
            SET status = 'finished', home_score = $2, away_score = $3,
                result_source = 'api-football', result_synced_at = now()
          WHERE id = $1`,
        [match.id, fixture.goals.home, fixture.goals.away],
      );
      summary.results_recorded += 1;
    }

    // Fase 5 — jogadores dos jogos próximos sem jogadores (1
    // requisição de lineups por jogo).
    const windowEnd = new Date(now.getTime() + cfg.playersWindowDays * 24 * 60 * 60 * 1000);
    const { rows: upcoming } = await pool.query<MatchRow>(
      `SELECT m.id, m.api_fixture_id, m.status, m.home_team, m.away_team, m.kickoff_at, m.result_synced_at
         FROM bolao_matches m
        WHERE m.edition_id = $1 AND m.status = 'scheduled' AND m.api_fixture_id IS NOT NULL
          AND m.kickoff_at >= $2 AND m.kickoff_at <= $3
          AND NOT EXISTS (SELECT 1 FROM bolao_match_players p WHERE p.match_id = m.id)
        ORDER BY m.kickoff_at ASC, m.id ASC`,
      [edition.id, now.toISOString(), windowEnd.toISOString()],
    );
    for (const match of upcoming) {
      let lineups;
      try {
        lineups = await client.getFixtureLineups(match.api_fixture_id as number);
      } catch (err) {
        if (err instanceof ApiFootballBudgetExhausted) {
          summary.budget_exhausted = true;
          return finish();
        }
        throw err;
      }
      const home = normalizeTeamName(match.home_team);
      const away = normalizeTeamName(match.away_team);
      const seen = new Set<string>();
      for (const lineup of lineups) {
        const teamNorm = normalizeTeamName(lineup.team.name);
        const team = teamNorm === home ? 'home' : teamNorm === away ? 'away' : null;
        if (!team) {
          log({ msg: 'bolao_sync_lineup_team_unknown', team: lineup.team.name, match_id: match.id });
          continue;
        }
        const players = [...lineup.startXI, ...lineup.substitutes];
        for (const entry of players) {
          const name = (entry.player?.name ?? '').trim();
          if (!name) continue;
          const key = `${team}:${name.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const inserted = await pool.query(
            `INSERT INTO bolao_match_players (match_id, player_name, team, goals_scored)
             VALUES ($1, $2, $3, 0)
             ON CONFLICT (match_id, player_name) DO NOTHING
             RETURNING id`,
            [match.id, name, team],
          );
          summary.players_added += inserted.rows.length;
        }
      }
    }

    return finish();
  } catch (err) {
    if (err instanceof ApiFootballBudgetExhausted) {
      summary.budget_exhausted = true;
      return finish();
    }
    if (err instanceof ApiFootballNotConfigured) {
      // Sem chave, a sincronização nem começa: erro explícito, sem
      // escrever nada (o endpoint mapeia para 503).
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return finish(message);
  }
}

export async function getBolaoSyncStatus(
  pool: pg.Pool,
  opts: { editionId?: string; editionName?: string; seasonLabel?: string } = {},
): Promise<BolaoSyncStatus> {
  const editionName = opts.editionName ?? process.env.BOLAO_EDITION_NAME ?? BOLAO_DEFAULT_EDITION_NAME;
  const seasonLabel = opts.seasonLabel ?? process.env.BOLAO_SEASON_LABEL ?? BOLAO_DEFAULT_SEASON_LABEL;
  const { rows } = await pool.query<{
    id: string;
    name: string;
    season: string;
    api_league_id: number | null;
    api_season: number | null;
  }>(
    opts.editionId
      ? 'SELECT id, name, season, api_league_id, api_season FROM bolao_editions WHERE id = $1'
      : 'SELECT id, name, season, api_league_id, api_season FROM bolao_editions WHERE name = $1 AND season = $2',
    opts.editionId ? [opts.editionId] : [editionName, seasonLabel],
  );
  if (!rows[0]) {
    return {
      edition_id: null,
      edition_name: null,
      season: null,
      api_league_id: null,
      api_season: null,
      matches_total: 0,
      matches_scheduled: 0,
      matches_finished: 0,
      matches_cancelled: 0,
      matches_with_result: 0,
      players_total: 0,
      scorers_total: 0,
      last_result_synced_at: null,
    };
  }
  const edition = rows[0];
  const counts = await pool.query<{ status: string; n: string }>(
    'SELECT status, COUNT(*)::text AS n FROM bolao_matches WHERE edition_id = $1 GROUP BY status',
    [edition.id],
  );
  const byStatus = new Map(counts.rows.map((r) => [r.status, Number(r.n)]));
  const totals = await pool.query<{
    players_total: string;
    scorers_total: string;
    matches_with_result: string;
    last_result_synced_at: string | null;
  }>(
    `SELECT
       (SELECT COUNT(*)::text FROM bolao_match_players p
         JOIN bolao_matches m ON m.id = p.match_id WHERE m.edition_id = $1) AS players_total,
       (SELECT COUNT(*)::text FROM bolao_match_players p
         JOIN bolao_matches m ON m.id = p.match_id
        WHERE m.edition_id = $1 AND p.goals_scored > 0) AS scorers_total,
       (SELECT COUNT(*)::text FROM bolao_matches
         WHERE edition_id = $1 AND result_synced_at IS NOT NULL) AS matches_with_result,
       (SELECT MAX(result_synced_at) FROM bolao_matches WHERE edition_id = $1) AS last_result_synced_at`,
    [edition.id],
  );
  const t = totals.rows[0];
  const total =
    (byStatus.get('scheduled') ?? 0) + (byStatus.get('finished') ?? 0) + (byStatus.get('cancelled') ?? 0);
  return {
    edition_id: edition.id,
    edition_name: edition.name,
    season: edition.season,
    api_league_id: edition.api_league_id,
    api_season: edition.api_season,
    matches_total: total,
    matches_scheduled: byStatus.get('scheduled') ?? 0,
    matches_finished: byStatus.get('finished') ?? 0,
    matches_cancelled: byStatus.get('cancelled') ?? 0,
    matches_with_result: Number(t.matches_with_result),
    players_total: Number(t.players_total),
    scorers_total: Number(t.scorers_total),
    last_result_synced_at: t.last_result_synced_at,
  };
}
