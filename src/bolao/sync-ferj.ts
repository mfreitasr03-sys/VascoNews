// bolao/sync-ferj.ts — sincronização de jogos/resultados do Bolão
// via FERJ (etapa B2.1, decisão de Marlon, 2026-12-09 ~23:22 -03).
//
// A D2 foi SUPERADA: o plano gratuito da API-Football não cobre a
// temporada 2027 do Carioca (erro da API na 1ª rodada manual do
// workflow: "Free plans do not have access to this season, try from
// 2022 to 2024" — 0 jogos). A fonte do Carioca 2027 é a FERJ
// (Central de Jogos, https://www.fferj.com.br/partidas) — ver
// src/bolao/ferj.ts e docs/DECISOES.md (B2.1). O sync da B2
// (src/bolao/sync.ts, API-Football) continua no lugar, sem uso pelo
// endpoint — o endpoint POST /bolao/admin/sync e o CLI
// `npm run bolao:sync` passam a rodar ESTE sync (o workflow diário
// segue funcionando sem alteração: mesmo contrato 202/409 e mesmo
// formato do status).
//
// O que a rodada faz (sempre NESTA ordem, idempotente — rodar duas
// vezes não duplica nada):
//   1. Resolve a edição (Campeonato Carioca 2027 por padrão): cria
//      como 'draft' se não existir. NÃO toca em api_league_id /
//      api_season (campos da B2, que ficam como estão).
//   2. Semeia os 6 jogos do Vasco sorteados em 27/11/2026 (Conselho
//      Arbitral da FERJ — datas das rodadas, SEM hora): a semente só
//      dispara para a edição Campeonato Carioca / 2027 (nunca para
//      edições de teste ou de outro campeonato). A semente NUNCA
//      apaga nem regride dado vindo da FERJ: se o jogo já existe
//      (mesma chave ou mesmos times ±2 dias), a semente não duplica
//      nem corrige a data de volta.
//   3. Busca a Central de Jogos (visão do mês — 1 requisição; +1
//      para o mês anterior nos 3 primeiros dias do mês) e, em
//      temporada (jan–mar), o backfill da visão por dia dos 7 dias
//      anteriores a hoje (F7 — fecha o gap da paginação do mês, que
//      só renderiza a página 1). Extrai os jogos do Carioca Série A (o
//      rótulo da competição decide — ver isCariocaSerieA em
//      ferj.ts). Bloco malformado é pulado e contado
//      (skipped_blocks); se NENHUM jogo válido for extraído de
//      páginas que tinham blocos de jogo, a rodada falha com erro
//      claro (layout da FERJ pode ter mudado). Em temporada (jan–mar),
//      NENHUM bloco detectado em nenhuma página (0 válidos, 0
//      ignorados, 0 pulados) também falha — mês vazio de verdade só
//      completa ok fora da temporada (ex.: dezembro). Jogos que vêm
//      no mês e no dia são deduplicados pela chave antes do upsert.
//   4. Upsert dos jogos por ferj_key (UNIQUE por (edition_id,
//      ferj_key) — migration 014): a data da rodada pode andar 1 dia
//      na tabela detalhada, então, se a chave exata não casar, a
//      sincronização procura os mesmos times (canônicos) num raio de
//      ±2 dias e CORRIGE a linha existente (data/hora/chave) em vez
//      de duplicar. A hora, quando a FERJ publica, preenche o
//      kickoff_at (que nasce NULL — nunca se inventa horário).
//   5. Resultados: jogos encerrados (ENCERRADO) com placar viram
//      'finished' com o placar oficial, result_source='ferj' e
//      result_synced_at. Jogo encerrado sem placar na página é
//      registrado em log e pulado (não vira resultado). Jogo
//      adiado/cancelado/suspenso vira 'cancelled' (só se ainda
//      'scheduled') — se for remarcado, a FERJ mostra a nova data e
//      a reconciliação da fase 4 acerta a linha.
//   7. Gatilho da apuração (B5): ao fim da rodada, os jogos
//      finalizados COM placar presentes no lote buscado são apurados
//      automaticamente (scoreBolaoMatch — ver src/bolao/score.ts).
//      Jogo com resultado NOVO é apurado do zero; jogo já apurado
//      numa rodada anterior conta como already_scored (idempotente —
//      rodar duas vezes não duplica nada). Se a rodada veio com
//      --force e o placar foi re-registrado, a apuração roda COM
//      --force e corrige os pontos (ajuste no histórico, sem
//      reescrever o original). Apuração SÓ em edição 'open' ou
//      'closed': em edição 'draft' os jogos são pulados (contados
//      em scoring.matches_skipped) — a próxima rodada após a
//      abertura apura, sem precisar de ação manual. Erro de
//      apuração num jogo NÃO derruba o sync: vai para o log
//      (bolao_sync_score_failed) e para o resumo (scoring.
//      matches_failed); o sync continua ok. Jogos finalizados que
//      NÃO estão no lote buscado (fora da visão do mês + backfill
//      de 7 dias) não são apurados nesta rodada — o CLI
//      `bolao:score --edition` cobre esses casos.
//   6. Rodadas: a FERJ não mostra o número da rodada — só data/hora.
//      A rodada é deduzida do calendário sorteado (janelas de cada
//      rodada da Taça Guanabara, ver ROUND_WINDOWS) e o mata-mata
//      sem número vira 7, 8, 9... na ordem das datas (mesma convenção
//      da B2 para mata-mata). Data fora de qualquer janela e longe
//      de todas (quase certamente erro de parse) é pulada com log.
//
// Orçamento (FERJ, sem teto): 1 requisição por rodada fora da
// temporada (a visão do mês); 2 nos 3 primeiros dias do mês (mês
// anterior junto). Em temporada (jan–mar), +7 da visão por dia
// (backfill F7) — até 8/dia, 9 nos dias 1–3. Sem polling, sem
// placar ao vivo.
//
// Concorrência: o endpoint POST /bolao/admin/sync guarda a rodada
// em curso em memória (409 se já houver uma); entre processos a
// sincronização é segura porque todos os writes são upserts por
// (edition_id, ferj_key) — duas rodadas simultâneas convergem para
// o mesmo estado.

import type pg from 'pg';
import {
  createFerjClient,
  buildFerjKey,
  canonicalTeamKey,
  type FerjClient,
  type FerjMatch,
} from './ferj.js';
import type { BolaoSyncSummary, BolaoSyncScoringSummary } from './sync.js';
import { scoreBolaoMatch } from './score.js';

export const BOLAO_FERJ_DEFAULT_EDITION_NAME = 'Campeonato Carioca';
export const BOLAO_FERJ_DEFAULT_SEASON_LABEL = '2027';

/** Fuso do calendário do Carioca (BRT, sem horário de verão desde 2019). */
export const FERJ_TIMEZONE_OFFSET = '-03:00';

/** Janela (em dias) da reconciliação de data: a data da rodada pode andar. */
export const FERJ_DATE_RECONCILE_DAYS = 2;

/**
 * Dias de backfill da visão por dia em temporada (F7): a visão do
 * mês só renderiza a página 1 (~2–4 dias em janeiro), então buscar
 * os 7 dias ANTERIORES a hoje cobre um intervalo sem rodar de até
 * ~7 dias (a visão do mês já cobre hoje e os dias recentes — o
 * backfill é para os dias que caíram da página 1). Fora da
 * temporada não há backfill (não há jogo).
 */
export const FERJ_DAY_BACKFILL_DAYS = 7;

// ---------------------------------------------------------------------------
// Semente: os 6 jogos do Vasco na Taça Guanabara 2027 (sorteio FERJ)
// ---------------------------------------------------------------------------

export interface FerjSeedFixture {
  round: number;
  /** Data da rodada (AAAA-MM-DD) — pode andar 1 dia na tabela detalhada. */
  date: string;
  homeTeam: string;
  awayTeam: string;
  /** Estádio — só onde o sorteio divulgado informou; null nos demais. */
  venue: string | null;
}

/**
 * Jogos do Vasco sorteados no Conselho Arbitral da FERJ em 27/11/2026
 * (ordem dos confrontos + datas das rodadas, SEM horários — a tabela
 * detalhada "desmembrada", com horas, só sai no início de janeiro de
 * 2027, precedente de 2026). Fonte: FERJ, via imprensa citando a
 * federação (Golmob, Jogada10, 365Scores, Fluminense.com.br — links
 * no relatório da investigação). NADA aqui é inventado: datas são as
 * das rodadas; estádios só onde foram divulgados (São Januário nas
 * rodadas 1 e 3, Maracanã na 4); horários ficam NULL até a FERJ
 * publicar a tabela detalhada.
 */
export const FERJ_SEED_EDITION_NAME = 'Campeonato Carioca';
export const FERJ_SEED_SEASON_LABEL = '2027';
export const FERJ_SEED_FIXTURES_2027: FerjSeedFixture[] = [
  { round: 1, date: '2027-01-13', homeTeam: 'Vasco da Gama', awayTeam: 'Madureira', venue: 'São Januário' },
  { round: 2, date: '2027-01-17', homeTeam: 'Boavista', awayTeam: 'Vasco da Gama', venue: null },
  { round: 3, date: '2027-01-20', homeTeam: 'Vasco da Gama', awayTeam: 'Botafogo', venue: 'São Januário' },
  { round: 4, date: '2027-01-24', homeTeam: 'Fluminense', awayTeam: 'Vasco da Gama', venue: 'Maracanã' },
  { round: 5, date: '2027-01-31', homeTeam: 'Americano', awayTeam: 'Vasco da Gama', venue: null },
  { round: 6, date: '2027-02-06', homeTeam: 'Vasco da Gama', awayTeam: 'Portuguesa', venue: null },
];

// ---------------------------------------------------------------------------
// Rodadas pelo calendário sorteado (a FERJ não mostra o número)
// ---------------------------------------------------------------------------

interface RoundWindow {
  round: number;
  start: string;
  end: string;
}

/** Janelas das 6 rodadas da Taça Guanabara 2027 (sorteio FERJ 27/11/2026). */
export const FERJ_ROUND_WINDOWS: RoundWindow[] = [
  { round: 1, start: '2027-01-13', end: '2027-01-14' },
  { round: 2, start: '2027-01-17', end: '2027-01-18' },
  { round: 3, start: '2027-01-20', end: '2027-01-21' },
  { round: 4, start: '2027-01-23', end: '2027-01-24' },
  { round: 5, start: '2027-01-30', end: '2027-01-31' },
  { round: 6, start: '2027-02-06', end: '2027-02-07' },
];

function daysBetween(a: string, b: string): number {
  const ms = new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime();
  return Math.round(ms / 86400000);
}

/**
 * Rodada de uma data: janela exata → o número da janela; jogo de
 * grupo remarcado para até 3 dias de uma janela → a rodada da janela
 * mais próxima (F4 — antes, qualquer data após o fim da última
 * janela, 07/02, virava mata-mata 7+ mesmo sendo remarcação da
 * rodada 6, ex.: 08–10/02); depois da última janela E longe dela
 * (mata-mata) → 7, 8, 9... na ordem das datas (o chamador passa as
 * datas desconhecidas já ordenadas — ver assignFerjRounds); fora
 * disso → null (data sem rodada conhecida — quase certamente erro
 * de parse; o sync pula com log).
 */
export function roundForDate(
  date: string,
  knockoutDatesSorted: string[] = [],
): number | null {
  for (const w of FERJ_ROUND_WINDOWS) {
    if (date >= w.start && date <= w.end) return w.round;
  }
  // Remarcado perto de uma janela (até 3 dias): mantém a rodada da
  // janela mais próxima — verificado ANTES do mata-mata, senão um
  // jogo da rodada 6 remarcado para 08–10/02 ganharia número 7+.
  let best: { round: number; dist: number } | null = null;
  for (const w of FERJ_ROUND_WINDOWS) {
    const dist = Math.min(
      Math.abs(daysBetween(date, w.start)),
      Math.abs(daysBetween(date, w.end)),
    );
    if (!best || dist < best.dist) best = { round: w.round, dist };
  }
  if (best && best.dist <= 3) return best.round;
  const lastEnd = FERJ_ROUND_WINDOWS[FERJ_ROUND_WINDOWS.length - 1].end;
  if (date > lastEnd) {
    const idx = knockoutDatesSorted.indexOf(date);
    if (idx >= 0) return 7 + idx;
    return 7 + knockoutDatesSorted.filter((d) => d < date).length;
  }
  return null;
}

/** Atribui a rodada a cada jogo FERJ (mata-mata vira 7, 8, 9... por data). */
export function assignFerjRounds(matches: FerjMatch[]): Map<string, number> {
  const lastEnd = FERJ_ROUND_WINDOWS[FERJ_ROUND_WINDOWS.length - 1].end;
  // Só datas de mata-mata entram na contagem 7, 8, 9... — jogo de
  // grupo remarcado para até 3 dias depois do fim da última janela
  // mantém a rodada 6 (F4) e NÃO desloca a numeração do mata-mata
  // (sem o filtro, um jogo em 08/02 empurraria o mata-mata de 21/02
  // de 7 para 8).
  const knockoutDates = [...new Set(matches.map((m) => m.date))]
    .filter((d) => d > lastEnd && daysBetween(lastEnd, d) > 3)
    .sort();
  const rounds = new Map<string, number>();
  for (const m of matches) {
    const r = roundForDate(m.date, knockoutDates);
    if (r !== null) rounds.set(buildFerjKey(m.date, m.homeTeam, m.awayTeam), r);
  }
  return rounds;
}

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

export interface BolaoFerjSyncOptions {
  /** Id da edição no banco (UUID). Sem ele, resolve por nome+temporada. */
  editionId?: string;
  editionName?: string;
  seasonLabel?: string;
  /** Re-aplica o resultado de jogos já sincronizados. Padrão false. */
  force?: boolean;
  /** Data de "hoje" (AAAA-MM-DD, BRT) — injetada nos testes; sem ela, hoje. */
  today?: string;
  /** Semente de jogos conhecidos — padrão: os 6 do Vasco em 2027. */
  seedFixtures?: FerjSeedFixture[];
  /** Cliente injetado (testes usam fake). Sem ele, o cliente real. */
  client?: FerjClient;
}

function envInt(name: string): number | null {
  const raw = process.env[name];
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Data de hoje em America/Sao_Paulo (UTC-3 o ano todo, sem DST desde 2019). */
export function todayInSaoPaulo(now = new Date()): string {
  return new Date(now.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function resolveFerjClientOptions(): Parameters<typeof createFerjClient>[0] {
  return {
    baseUrl: process.env.BOLAO_FERJ_BASE_URL || undefined,
    genero: process.env.BOLAO_FERJ_GENERO || undefined,
    campeonatoId: envInt('BOLAO_FERJ_CAMPEONATO_ID'),
    serieId: envInt('BOLAO_FERJ_SERIE_ID'),
    categoriaId: envInt('BOLAO_FERJ_CATEGORIA_ID'),
    competition: process.env.BOLAO_FERJ_COMPETITION || undefined,
    timeoutMs: envInt('BOLAO_FERJ_TIMEOUT_MS') ?? undefined,
  };
}

function log(obj: Record<string, unknown>): void {
  console.log(JSON.stringify(obj));
}

/** Apito ISO (BRT) a partir de data + hora da FERJ — null sem hora. */
export function kickoffIso(date: string, time: string | null): string | null {
  if (!time) return null;
  return `${date}T${time}:00${FERJ_TIMEZONE_OFFSET}`;
}

interface MatchRow {
  id: string;
  ferj_key: string | null;
  status: string;
  round: number | null;
  home_team: string;
  away_team: string;
  kickoff_at: string | null;
  // O pg devolve DATE como Date em runtime (a coluna é DATE).
  kickoff_date: string | Date | null;
  venue: string | null;
  result_synced_at: string | null;
}

async function resolveEdition(
  pool: pg.Pool,
  opts: { editionId?: string; editionName: string; seasonLabel: string },
): Promise<{ id: string; name: string; season: string; status: string }> {
  if (opts.editionId) {
    const { rows } = await pool.query<{ id: string; name: string; season: string; status: string }>(
      'SELECT id, name, season, status FROM bolao_editions WHERE id = $1',
      [opts.editionId],
    );
    if (!rows[0]) throw new Error(`edicao nao encontrada: ${opts.editionId}`);
    return rows[0];
  }
  const { rows } = await pool.query<{ id: string; name: string; season: string; status: string }>(
    'SELECT id, name, season, status FROM bolao_editions WHERE name = $1 AND season = $2',
    [opts.editionName, opts.seasonLabel],
  );
  if (rows[0]) return rows[0];
  const created = await pool.query<{ id: string; name: string; season: string; status: string }>(
    `INSERT INTO bolao_editions (name, season, status)
     VALUES ($1, $2, 'draft') RETURNING id, name, season, status`,
    [opts.editionName, opts.seasonLabel],
  );
  return created.rows[0];
}

// Cliente injetável em nível de módulo (mesmo padrão do
// setBolaoSyncClient da B2): os testes HTTP injetam um fake aqui para
// a rodada disparada pelo POST /bolao/admin/sync não precisar de rede.
// null restaura o cliente real (padrão).
let customClient: FerjClient | null = null;

/** Injeta um cliente da FERJ (testes). null restaura o padrão. */
export function setBolaoFerjSyncClient(client: FerjClient | null): void {
  customClient = client;
}

export async function syncBolaoFerj(
  pool: pg.Pool,
  opts: BolaoFerjSyncOptions = {},
): Promise<BolaoSyncSummary> {
  const editionName = opts.editionName ?? process.env.BOLAO_EDITION_NAME ?? BOLAO_FERJ_DEFAULT_EDITION_NAME;
  const seasonLabel = opts.seasonLabel ?? process.env.BOLAO_SEASON_LABEL ?? BOLAO_FERJ_DEFAULT_SEASON_LABEL;
  const today = opts.today ?? todayInSaoPaulo();
  const force = opts.force ?? false;
  const seedFixtures = opts.seedFixtures ?? FERJ_SEED_FIXTURES_2027;
  const startedAt = new Date().toISOString();
  const client = opts.client ?? customClient ?? createFerjClient(resolveFerjClientOptions());
  const summary: BolaoSyncSummary = {
    ok: false,
    source: 'ferj',
    edition_id: '',
    edition_name: editionName,
    season: seasonLabel,
    league_id: null,
    league_name: null,
    fixtures_fetched: 0,
    matches_upserted: 0,
    results_recorded: 0,
    requests_used: 0,
    requests_remaining: null,
    budget_exhausted: false,
    started_at: startedAt,
    finished_at: startedAt,
    skipped_blocks: 0,
    ignored_other_competitions: 0,
  };
  const finish = (error?: string): BolaoSyncSummary => {
    summary.requests_used = client.usage().requests;
    summary.finished_at = new Date().toISOString();
    if (error) summary.error = error;
    summary.ok = !error;
    log({ msg: 'bolao_ferj_sync_done', ...summary });
    return summary;
  };

  // Busca a linha de um jogo já cadastrado: primeiro pela chave
  // exata; se não casar, pelos mesmos times (canônicos) num raio de
  // ±2 dias — a data da rodada pode andar 1 dia na tabela detalhada.
  async function findExisting(
    editionId: string,
    match: { date: string; homeTeam: string; awayTeam: string },
  ): Promise<MatchRow | null> {
    const key = buildFerjKey(match.date, match.homeTeam, match.awayTeam);
    const exact = await pool.query<MatchRow>(
      `SELECT id, ferj_key, status, round, home_team, away_team, kickoff_at,
              kickoff_date, venue, result_synced_at
         FROM bolao_matches WHERE edition_id = $1 AND ferj_key = $2`,
      [editionId, key],
    );
    if (exact.rows[0]) return exact.rows[0];
    const from = new Date(`${match.date}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - FERJ_DATE_RECONCILE_DAYS);
    const to = new Date(`${match.date}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + FERJ_DATE_RECONCILE_DAYS);
    const candidates = await pool.query<MatchRow>(
      `SELECT id, ferj_key, status, round, home_team, away_team, kickoff_at,
              kickoff_date, venue, result_synced_at
         FROM bolao_matches
        WHERE edition_id = $1 AND status = 'scheduled'
          AND kickoff_date BETWEEN $2 AND $3`,
      [editionId, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)],
    );
    const homeKey = canonicalTeamKey(match.homeTeam);
    const awayKey = canonicalTeamKey(match.awayTeam);
    for (const row of candidates.rows) {
      if (
        canonicalTeamKey(row.home_team) === homeKey &&
        canonicalTeamKey(row.away_team) === awayKey
      ) {
        return row;
      }
    }
    return null;
  }

  try {
    // Fase 1 — resolve a edição (só nome+temporada; NÃO toca nos
    // campos api_league_id/api_season da B2).
    const edition = await resolveEdition(pool, {
      editionId: opts.editionId,
      editionName,
      seasonLabel,
    });
    summary.edition_id = edition.id;
    summary.edition_name = edition.name;
    summary.season = edition.season;

    // Fase 2 — semente dos 6 jogos do Vasco (SÓ para a edição
    // Campeonato Carioca / 2027 — nunca para edição de teste ou de
    // outro campeonato). A semente não duplica nem regride: se o
    // jogo já existe (chave exata ou mesmos times ±2 dias), ela não
    // escreve nada (a data/hora que a FERJ já corrigiu fica).
    const isSeedEdition =
      edition.name === FERJ_SEED_EDITION_NAME && edition.season === FERJ_SEED_SEASON_LABEL;
    if (isSeedEdition) {
      for (const seed of seedFixtures) {
        const key = buildFerjKey(seed.date, seed.homeTeam, seed.awayTeam);
        const existing = await findExisting(edition.id, seed);
        if (existing) {
          // Já existe (chave exata ou data reconciliada): a semente
          // só escreve quando muda algo de fato (rodada diferente
          // ou estádio ainda ausente) — re-toque sem mudança NÃO
          // conta como upsert (F5: a 2ª rodada contava 6 "upserted"
          // sem mudar nada). Nunca mexe em data/hora que a FERJ já
          // corrigiu.
          const roundChanged = existing.round !== seed.round;
          const venueFilled = existing.venue == null && seed.venue != null;
          if (roundChanged || venueFilled) {
            await pool.query(
              `UPDATE bolao_matches SET round = $2,
                 venue = COALESCE(venue, $3) WHERE id = $1`,
              [existing.id, seed.round, seed.venue],
            );
            summary.matches_upserted += 1;
          }
          continue;
        }
        await pool.query(
          `INSERT INTO bolao_matches
             (edition_id, round, home_team, away_team, kickoff_at, kickoff_date, ferj_key, venue)
           VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)
           ON CONFLICT (edition_id, ferj_key) DO UPDATE SET
             round = EXCLUDED.round,
             venue = COALESCE(bolao_matches.venue, EXCLUDED.venue)`,
          [edition.id, seed.round, seed.homeTeam, seed.awayTeam, seed.date, key, seed.venue],
        );
        summary.matches_upserted += 1;
      }
    }

    // Fase 3 — busca a Central de Jogos: o mês corrente e, nos 3
    // primeiros dias do mês, também o anterior (para não perder
    // resultados do fim do mês anterior se aquela rodada falhou).
    const [y, m, d] = today.split('-').map((n) => Number.parseInt(n, 10));
    const months: Array<{ year: number; month: number }> = [{ year: y, month: m }];
    if (d <= 3) {
      const prev = new Date(Date.UTC(y, m - 2, 1));
      months.push({ year: prev.getUTCFullYear(), month: prev.getUTCMonth() + 1 });
    }
    const fetched: FerjMatch[] = [];
    let skippedBlocks = 0;
    let ignoredOtherCompetitions = 0;
    for (const { year, month } of months) {
      const page = await client.fetchMonth(year, month);
      fetched.push(...page.matches);
      skippedBlocks += page.skippedBlocks;
      ignoredOtherCompetitions += page.ignoredOtherCompetitions;
    }

    // F7 — backfill da visão por dia (só em temporada): a visão do
    // mês só renderiza a página 1 (~2–4 dias em janeiro), então um
    // intervalo sem rodar maior que isso perdia resultados. Buscar
    // os 7 dias ANTERIORES a hoje cobre um gap de até ~7 dias (a
    // visão do mês já cobre hoje e os dias recentes); além disso,
    // resultados ainda podem ser perdidos — o workflow diário é a
    // proteção, não o backfill. A página do dia tem a mesma
    // estrutura da do mês (mesmo parser). Falha num dia isolado NÃO
    // derruba a rodada: o mês já foi buscado — registra em log e
    // segue com o que veio (a falha aparece no log e o workflow
    // tenta de novo amanhã).
    const inSeason = m >= 1 && m <= 3;
    if (inSeason) {
      const todayDate = new Date(Date.UTC(y, m - 1, d));
      for (let back = FERJ_DAY_BACKFILL_DAYS; back >= 1; back--) {
        const dayDate = new Date(todayDate);
        dayDate.setUTCDate(dayDate.getUTCDate() - back);
        const dy = dayDate.getUTCFullYear();
        const dm = dayDate.getUTCMonth() + 1;
        const dd = dayDate.getUTCDate();
        try {
          const page = await client.fetchDay(dy, dm, dd);
          fetched.push(...page.matches);
          skippedBlocks += page.skippedBlocks;
          ignoredOtherCompetitions += page.ignoredOtherCompetitions;
        } catch (err) {
          log({
            msg: 'bolao_ferj_day_failed',
            date: `${dy}-${String(dm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Mês e dias se sobrepõem: o mesmo jogo pode vir duas vezes —
    // dedup pela chave antes de contar e de upsertar (senão o
    // contador matches_upserted inflava).
    {
      const seenKeys = new Set<string>();
      const deduped = fetched.filter((match) => {
        const key = buildFerjKey(match.date, match.homeTeam, match.awayTeam);
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      fetched.length = 0;
      fetched.push(...deduped);
    }
    summary.fixtures_fetched = fetched.length;
    summary.skipped_blocks = skippedBlocks;
    summary.ignored_other_competitions = ignoredOtherCompetitions;
    if (fetched.length > 0) summary.league_name = fetched[0].competition;

    // Layout da FERJ mudou? Se havia blocos com cara de jogo e
    // NENHUM foi extraído, a rodada falha com erro claro em vez de
    // fingir que o mês está vazio. Mês vazio de verdade (0 blocos)
    // completa ok — fora da temporada não há jogos mesmo.
    if (fetched.length === 0 && skippedBlocks > 0) {
      return finish(
        `nenhum jogo valido extraido da FERJ (${skippedBlocks} bloco(s) ignorado(s)); o layout da Central de Jogos pode ter mudado — ver src/bolao/ferj.ts`,
      );
    }
    // Buraco da guarda acima: se a página mudar a ponto de NENHUM
    // bloco ser detectado (0 válidos, 0 ignorados, 0 pulados), a
    // rodada completaria ok com 0 jogos — falha silenciosa total (foi
    // o caso real da auditoria da PR #32, antes da correção do
    // TIME_RE). Em temporada (jan–mar) isso é layout quebrado: a
    // Central de Jogos sempre lista partidas nesses meses. Fora da
    // temporada, 0 blocos pode ser mês vazio de verdade — completa ok.
    const totalBlocks = fetched.length + skippedBlocks + ignoredOtherCompetitions;
    if (totalBlocks === 0 && inSeason) {
      return finish(
        'nenhum bloco de jogo detectado na FERJ em plena temporada (jan-mar); o layout da Central de Jogos pode ter mudado — ver src/bolao/ferj.ts',
      );
    }

    // Fase 4 — upsert dos jogos por ferj_key (+ reconciliação de data).
    const rounds = assignFerjRounds(fetched);
    // Candidatos à apuração automática (fase 6, B5): jogos
    // finalizados COM placar presentes neste lote. forceScore é
    // true só quando ESTA rodada re-registrou o resultado com
    // --force (correção de resultado → re-apura com --force).
    const toScore: Array<{ matchId: string; forceScore: boolean }> = [];
    for (const match of fetched) {
      const key = buildFerjKey(match.date, match.homeTeam, match.awayTeam);
      const round = rounds.get(key);
      if (round === undefined) {
        log({
          msg: 'bolao_ferj_round_unknown',
          ferj_key: key,
          date: match.date,
          home: match.homeTeam,
          away: match.awayTeam,
        });
        continue;
      }
      const kickoffAt = kickoffIso(match.date, match.time);
      const existing = await findExisting(edition.id, match);
      if (existing) {
        // Data corrigida (a FERJ publicou noutra data) ou hora/estádio
        // novos: atualiza a linha existente — nunca duplica.
        // kickoff_date volta do pg como Date: normaliza para AAAA-MM-DD
        // antes de comparar, senão todo jogo pareceria "corrigido".
        const existingDate =
          existing.kickoff_date instanceof Date
            ? existing.kickoff_date.toISOString().slice(0, 10)
            : existing.kickoff_date;
        const dateChanged = existingDate !== match.date || existing.ferj_key !== key;
        await pool.query(
          `UPDATE bolao_matches SET
             round = $2, home_team = $3, away_team = $4,
             kickoff_at = COALESCE($5, kickoff_at),
             kickoff_date = $6, ferj_key = $7,
             venue = COALESCE($8, venue)
           WHERE id = $1`,
          [
            existing.id, round, match.homeTeam, match.awayTeam,
            kickoffAt, match.date, key, match.venue,
          ],
        );
        if (dateChanged) {
          log({
            msg: 'bolao_ferj_date_corrected',
            match_id: existing.id,
            from_date: existingDate,
            to_date: match.date,
            ferj_key: key,
          });
        }
      } else {
        await pool.query(
          `INSERT INTO bolao_matches
             (edition_id, round, home_team, away_team, kickoff_at, kickoff_date, ferj_key, venue)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (edition_id, ferj_key) DO UPDATE SET
             round = EXCLUDED.round,
             home_team = EXCLUDED.home_team,
             away_team = EXCLUDED.away_team,
             kickoff_at = COALESCE(EXCLUDED.kickoff_at, bolao_matches.kickoff_at),
             kickoff_date = EXCLUDED.kickoff_date,
             venue = COALESCE(EXCLUDED.venue, bolao_matches.venue)`,
          [
            edition.id, round, match.homeTeam, match.awayTeam,
            kickoffAt, match.date, key, match.venue,
          ],
        );
      }
      summary.matches_upserted += 1;

      // Fase 5 — resultados (só o placar oficial da FERJ, sem
      // requisição extra: ele já veio na página da fase 3). A linha
      // foi criada/atualizada na fase 4 — busca de novo para ter o
      // estado atual (a fase 4 não mexe em status/placar).
      const row = existing ?? (await findExisting(edition.id, match));
      if (!row) continue;
      if (match.status === 'cancelled') {
        // Só cancela o que ainda está agendado; jogo encerrado com
        // resultado não volta para 'cancelled'. Se for remarcado, a
        // FERJ mostra a nova data e a reconciliação da fase 4 acerta
        // a linha.
        if (row.status === 'scheduled') {
          await pool.query(
            "UPDATE bolao_matches SET status = 'cancelled' WHERE id = $1 AND status = 'scheduled'",
            [row.id],
          );
        }
        continue;
      }
      if (match.status !== 'finished') continue;
      if (match.homeScore === null || match.awayScore === null) {
        log({
          msg: 'bolao_sync_finished_without_score',
          ferj_key: key,
          status: 'ENCERRADO',
        });
        continue;
      }
      if (row.status === 'finished' && row.result_synced_at && !force) {
        // Resultado já registrado numa rodada anterior: sem
        // re-registro, mas o jogo continua candidato à apuração —
        // cobre a edição que foi ABERTA depois do resultado (a
        // apuração só vale em edição aberta ou fechada; em 'draft'
        // a fase 6 pula). Sem --force: se já apurado, conta como
        // already_scored, sem duplicar.
        toScore.push({ matchId: row.id, forceScore: false });
        continue;
      }
      await pool.query(
        `UPDATE bolao_matches
            SET status = 'finished', home_score = $2, away_score = $3,
                result_source = 'ferj', result_synced_at = now()
          WHERE id = $1`,
        [row.id, match.homeScore, match.awayScore],
      );
      summary.results_recorded += 1;
      toScore.push({ matchId: row.id, forceScore: force });
    }

    // Fase 6 — gatilho da apuração (B5): apura os jogos finalizados
    // com placar presentes neste lote. Em edição 'draft' todos são
    // pulados (a apuração só vale em edição aberta ou fechada) e a
    // próxima rodada após a abertura apura, sem ação manual. Erro
    // de apuração num jogo NÃO derruba o sync: vai para o log e
    // para o resumo (matches_failed).
    const scoring: BolaoSyncScoringSummary = {
      matches_total: toScore.length,
      matches_scored: 0,
      matches_already_scored: 0,
      matches_corrected: 0,
      matches_skipped: 0,
      matches_failed: 0,
      points_awarded: 0,
      points_adjusted: 0,
      skipped_reason: null,
    };
    if (edition.status === 'draft') {
      scoring.matches_skipped = toScore.length;
      scoring.skipped_reason =
        toScore.length > 0 ? 'edicao em preparacao (draft) — abra a edicao para apurar' : null;
    } else {
      for (const candidate of toScore) {
        try {
          const s = await scoreBolaoMatch(pool, candidate.matchId, new Date(), {
            force: candidate.forceScore,
          });
          if (!s.ok) {
            scoring.matches_skipped += 1;
            scoring.skipped_reason = s.reason;
            continue;
          }
          if (s.predictions_corrected > 0) scoring.matches_corrected += 1;
          if (s.predictions_scored > 0) scoring.matches_scored += 1;
          if (
            s.predictions_scored === 0 &&
            s.predictions_corrected === 0 &&
            s.predictions_already_scored > 0
          ) {
            scoring.matches_already_scored += 1;
          }
          scoring.points_awarded += s.points_awarded;
          scoring.points_adjusted += s.points_adjusted;
        } catch (err) {
          scoring.matches_failed += 1;
          log({
            msg: 'bolao_sync_score_failed',
            match_id: candidate.matchId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    summary.scoring = scoring;

    return finish();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return finish(message);
  }
}
