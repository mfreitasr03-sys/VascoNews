// bolao/check-coverage.ts — confirmação AO VIVO da cobertura da
// API-Football para o Bolão (etapa B2, decisão D2 de Marlon).
//
// Sem cobertura confiável de (a) Campeonato Carioca e (b) autores de
// gol, não há apuração do bônus de 5 pontos (D3). Esta confirmação
// DEVE ser feita com a chave ligada, antes da primeira sincronização
// real — e repetida se a liga/temporada mudar.
//
// Como rodar (a chave NUNCA vai no comando nem no chat; ela já está
// como env API_FOOTBALL_KEY no Render ou no ambiente local):
//   npm run bolao:check-coverage
// Sem a chave, o script NÃO falha o deploy nem a entrega: imprime
// { ok: false, pending: 'API_FOOTBALL_KEY ausente...' } e sai com
// código 2 — a confirmação fica registrada como PENDENTE em
// docs/DECISOES.md (B2) até alguém com a chave rodá-la.
//
// O que o script verifica (5 requisições no total, do teto de 100/dia):
//   1. GET /leagues?search=Carioca&season=2027 — a liga existe? qual
//      o id? a temporada 2027 tem cobertura de events e lineups?
//   2. GET /fixtures?league=<id>&season=2027 — quantos jogos? a
//      estreia Vasco x Madureira em 13/01/2027 está na lista?
//   3. GET /fixtures?league=<id>&season=2026 — pega um jogo
//      ENCERRADO (FT) da temporada anterior para provar eventos.
//   4. GET /fixtures/events?fixture=<id> — há eventos type=Goal
//      com player.name preenchido? (é o dado do bônus de goleador)
//   5. GET /fixtures/lineups?fixture=<id> — há escalação + reservas
//      dos dois times? (é a lista de jogadores do palpite, B3)
//
// Saída: JSON com os checks + veredito `coverage_ok`. O veredito é
// `true` só quando TODOS os checks passam. O resultado deve ser
// copiado para docs/DECISOES.md (B2) e para a PR da B2.

import {
  createApiFootballClient,
  type ApiFootballClient,
  ApiFootballNotConfigured,
} from './api-football.js';
import { BOLAO_DEFAULT_LEAGUE_ID, BOLAO_DEFAULT_SEASON } from './sync.js';

export interface CoverageCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CoverageReport {
  ok: boolean;
  coverage_ok: boolean;
  league_id_configured: number;
  league_id_found: number | null;
  league_name: string | null;
  season: number;
  checks: CoverageCheck[];
  requests_used: number;
  pending?: string;
}

function normalizeTeamName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function checkApiFootballCoverage(
  client: ApiFootballClient,
  opts: { leagueId?: number; season?: number } = {},
): Promise<CoverageReport> {
  const season = opts.season ?? BOLAO_DEFAULT_SEASON;
  const leagueIdConfigured = opts.leagueId ?? BOLAO_DEFAULT_LEAGUE_ID;
  const checks: CoverageCheck[] = [];
  const usedBefore = client.usage().used;

  // 1 — a liga existe? (busca por nome; o id configurado é só o padrão)
  const leagues = await client.searchLeagues('Carioca', season);
  const candidates = leagues.filter(
    (l) =>
      l.league.name.toLowerCase().includes('carioca') &&
      l.country.name.toLowerCase().includes('brazil'),
  );
  // Preferência: "Carioca - 1" (Série A); senão, o primeiro candidato.
  const found =
    candidates.find((l) => normalizeTeamName(l.league.name) === 'carioca - 1') ??
    candidates[0] ??
    null;
  const leagueId = found?.league.id ?? null;
  const seasonCoverage = found?.seasons.find((s) => s.year === season);
  checks.push({
    name: 'league_found',
    ok: found !== null,
    detail: found
      ? `liga encontrada: ${found.league.name} (id=${found.league.id}, pais=${found.country.name}); candidatos: ${candidates.map((c) => `${c.league.name}#${c.league.id}`).join(', ') || 'nenhum'}`
      : `nenhuma liga 'Carioca' do Brasil encontrada na busca (retorno: ${leagues.length} ligas)`,
  });
  checks.push({
    name: 'season_coverage_events_lineups',
    ok:
      seasonCoverage !== undefined &&
      seasonCoverage.coverage.fixtures.events === true &&
      seasonCoverage.coverage.fixtures.lineups === true,
    detail: seasonCoverage
      ? `temporada ${season}: events=${seasonCoverage.coverage.fixtures.events}, lineups=${seasonCoverage.coverage.fixtures.lineups}, current=${seasonCoverage.current}`
      : `temporada ${season} nao consta nas seasons da liga`,
  });
  if (found && leagueId !== leagueIdConfigured) {
    checks.push({
      name: 'league_id_matches_config',
      ok: false,
      detail: `ATENCAO: o id encontrado (${leagueId}) difere do configurado (BOLAO_API_FOOTBALL_LEAGUE_ID=${leagueIdConfigured}) — atualize a env antes da 1a sincronizacao real`,
    });
  }

  // 2 — jogos da temporada (inclui a estreia Vasco x Madureira 13/01).
  let fixtures2027Count = 0;
  let premiereFound = false;
  if (leagueId !== null) {
    const fixtures = await client.getFixtures(leagueId, season);
    fixtures2027Count = fixtures.length;
    premiereFound = fixtures.some((f) => {
      const home = normalizeTeamName(f.teams.home.name);
      const away = normalizeTeamName(f.teams.away.name);
      return (
        home.includes('vasco') &&
        away.includes('madureira') &&
        f.fixture.date.startsWith('2027-01-13')
      );
    });
  }
  checks.push({
    name: 'fixtures_2027_present',
    ok: fixtures2027Count > 0,
    detail: `${fixtures2027Count} jogos devolvidos para league=${leagueId} season=${season}`,
  });
  checks.push({
    name: 'premiere_vasco_madureira_2027_01_13',
    ok: premiereFound,
    detail: premiereFound
      ? 'Vasco x Madureira em 13/01/2027 presente na lista de jogos'
      : 'Vasco x Madureira em 13/01/2027 NAO encontrado na lista de jogos',
  });

  // 3–5 — autores de gol + escalações, provados num jogo encerrado
  // da temporada anterior (a de 2027 ainda não começou).
  let goalsWithPlayer = 0;
  let lineupPlayers = 0;
  let finishedFixtureId: number | null = null;
  if (leagueId !== null) {
    const past = await client.getFixtures(leagueId, season - 1);
    const finished = past.find((f) => f.fixture.status.short === 'FT');
    finishedFixtureId = finished?.fixture.id ?? null;
    checks.push({
      name: 'finished_fixture_for_events_probe',
      ok: finishedFixtureId !== null,
      detail: finishedFixtureId !== null
        ? `jogo encerrado para prova de eventos: fixture ${finishedFixtureId} (${finished?.teams.home.name} x ${finished?.teams.away.name})`
        : `nenhum jogo FT encontrado na temporada ${season - 1} para provar eventos`,
    });
    if (finishedFixtureId !== null) {
      const events = await client.getFixtureEvents(finishedFixtureId);
      goalsWithPlayer = events.filter(
        (e) => e.type === 'Goal' && (e.player?.name ?? '').trim().length > 0,
      ).length;
      checks.push({
        name: 'goal_events_with_scorer',
        ok: goalsWithPlayer > 0,
        detail: `${events.length} eventos no jogo ${finishedFixtureId}, dos quais ${goalsWithPlayer} gols com autor preenchido (player.name)`,
      });
      const lineups = await client.getFixtureLineups(finishedFixtureId);
      lineupPlayers = lineups.reduce(
        (acc, l) => acc + l.startXI.length + l.substitutes.length,
        0,
      );
      checks.push({
        name: 'lineups_with_players',
        ok: lineupPlayers > 0 && lineups.length >= 2,
        detail: `${lineups.length} escalacoes, ${lineupPlayers} jogadores (titulares + reservas) no jogo ${finishedFixtureId}`,
      });
    }
  }

  const coverageOk = checks.every((c) => c.ok);
  return {
    ok: coverageOk,
    coverage_ok: coverageOk,
    league_id_configured: leagueIdConfigured,
    league_id_found: leagueId,
    league_name: found?.league.name ?? null,
    season,
    checks,
    requests_used: client.usage().used - usedBefore,
  };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main(): Promise<void> {
  let client: ApiFootballClient;
  try {
    client = createApiFootballClient();
  } catch (err) {
    if (err instanceof ApiFootballNotConfigured) {
      const report: CoverageReport = {
        ok: false,
        coverage_ok: false,
        league_id_configured: envInt('BOLAO_API_FOOTBALL_LEAGUE_ID', BOLAO_DEFAULT_LEAGUE_ID),
        league_id_found: null,
        league_name: null,
        season: envInt('BOLAO_API_FOOTBALL_SEASON', BOLAO_DEFAULT_SEASON),
        checks: [],
        requests_used: 0,
        pending:
          'API_FOOTBALL_KEY ausente no ambiente — a confirmacao de cobertura esta PENDENTE. Defina a chave como env (Render ou local, nunca no chat/repo) e rode novamente: npm run bolao:check-coverage',
      };
      console.log(JSON.stringify(report, null, 2));
      process.exit(2);
    }
    throw err;
  }
  const report = await checkApiFootballCoverage(client, {
    leagueId: envInt('BOLAO_API_FOOTBALL_LEAGUE_ID', BOLAO_DEFAULT_LEAGUE_ID),
    season: envInt('BOLAO_API_FOOTBALL_SEASON', BOLAO_DEFAULT_SEASON),
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.coverage_ok ? 0 : 1);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(JSON.stringify({ msg: 'bolao_check_coverage_error', err: String(err) }));
    process.exit(1);
  });
}
