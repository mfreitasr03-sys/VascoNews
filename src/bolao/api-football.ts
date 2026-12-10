// bolao/api-football.ts — cliente HTTP da API-Football v3 (etapa B2).
//
// Decisão D2 de Marlon (2026-12-09): fonte de jogos/resultados do
// Bolão é a API-Football, plano GRATUITO — 100 requisições/dia,
// 10/min, sem cartão. Base https://v3.football.api-sports.io/,
// autenticação pelo header `x-apisports-key` com a chave da env
// API_FOOTBALL_KEY.
//
// A CHAVE NUNCA passa pelo chat, nunca é pedida no chat e nunca
// aparece em logs, PRs ou arquivos: ela vai SÓ por variável de
// ambiente no provedor de hospedagem (Render) ou no ambiente local
// de quem roda a sincronização. Este módulo lê
// process.env.API_FOOTBALL_KEY e nunca a registra em log — nem em
// caso de erro (a mensagem de erro nunca inclui headers).
//
// Limites (respeitados aqui, não só documentados):
//   - 10 requisições/min: as chamadas são serializadas com um
//     intervalo mínimo de 6 s entre elas (minIntervalMs, padrão
//     6000; 0 nos testes, via injeção).
//   - 100 requisições/dia: contador em memória por data UTC,
//     compartilhado entre instâncias do cliente no mesmo processo
//     (usageByDate). Quando a API devolve os headers
//     x-ratelimit-requests-remaining/limit, eles passam a ser a
//     contagem autoritativa. Ao esgotar, o cliente lança
//     ApiFootballBudgetExhausted ANTES de chamar a API.
//     Limitação conhecida: o contador é por processo — um restart
//     (ex.: o plano Free do Render dorme e acorda) zera a contagem
//     local. O risco é aceitável porque a sincronização diária usa
//     ~13 requisições (ver src/bolao/sync.ts) e a API responde
//     403/429 quando o teto REAL é atingido — esse erro é
//     registrado na rodada e a sincronização para com flag, sem
//     escrever dado parcial como se fosse completo.
//   - Sem polling, sem placar ao vivo: a B2 só faz sincronização
//     programada diária (POST /bolao/admin/sync ou CLI).
//
// O fetch é injetável (opts.fetchFn) e o cliente é injetável na
// sincronização (interface BolaoApiClient em sync.ts): os testes
// usam stub/fake sem rede. Nenhum teste deste módulo faz rede real
// — a verificação AO VIVO é o script src/bolao/check-coverage.ts,
// que só roda com a chave em ambiente seguro.

export const API_FOOTBALL_BASE_URL = 'https://v3.football.api-sports.io';

/** Teto do plano gratuito (requisições/dia). */
export const API_FOOTBALL_DAILY_LIMIT = 100;

/** Intervalo mínimo entre requisições (10/min → 6 s). */
export const API_FOOTBALL_MIN_INTERVAL_MS = 6000;

export type FetchFn = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

/** Erro interno: API_FOOTBALL_KEY ausente (mesmo padrão 503 do INGEST_TOKEN). */
export class ApiFootballNotConfigured extends Error {
  constructor() {
    super('api-football nao configurada (API_FOOTBALL_KEY ausente)');
    this.name = 'ApiFootballNotConfigured';
  }
}

/** Erro: teto diário do plano gratuito atingido (antes ou pela API). */
export class ApiFootballBudgetExhausted extends Error {
  constructor(
    public readonly used: number,
    public readonly limit: number,
  ) {
    super(`teto diario da API-Football atingido (${used}/${limit} requisicoes)`);
    this.name = 'ApiFootballBudgetExhausted';
  }
}

/** Erro: a API respondeu HTTP não-OK ou com `errors` não vazio. */
export class ApiFootballError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiFootballError';
  }
}

export interface ApiFootballUsage {
  /** Data UTC (YYYY-MM-DD) da contagem. */
  date: string;
  used: number;
  limit: number;
  /** Restante segundo a API (headers), quando informado; senão limit - used. */
  remaining: number;
  /** True quando `remaining` veio dos headers da API. */
  fromHeaders: boolean;
}

// Contagem por data UTC, compartilhada entre instâncias do cliente no
// mesmo processo (ver comentário no topo sobre restart do processo).
const usageByDate = new Map<string, { used: number; remainingFromHeaders: number | null }>();
let lastRequestAtMs = 0;
// Serializa as requisições (throttle de 10/min): cada chamada espera
// a anterior + o intervalo mínimo.
let throttleChain: Promise<void> = Promise.resolve();

function utcDateString(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Uso do dia (UTC) — para o resumo da sincronização e o status. */
export function getApiFootballUsage(
  now = new Date(),
  limit: number = API_FOOTBALL_DAILY_LIMIT,
): ApiFootballUsage {
  const date = utcDateString(now);
  const entry = usageByDate.get(date) ?? { used: 0, remainingFromHeaders: null };
  const remaining =
    entry.remainingFromHeaders ?? Math.max(0, limit - entry.used);
  return {
    date,
    used: entry.used,
    limit,
    remaining,
    fromHeaders: entry.remainingFromHeaders !== null,
  };
}

/** Zera a contagem — SÓ para testes. */
export function resetApiFootballUsageForTests(): void {
  usageByDate.clear();
  lastRequestAtMs = 0;
  throttleChain = Promise.resolve();
}

// ---------------------------------------------------------------------------
// Tipos (subconjunto dos campos que a B2 usa; a API devolve mais)
// ---------------------------------------------------------------------------

export interface ApiFootballLeagueInfo {
  id: number;
  name: string;
  country: string;
  season: number;
  round: string;
}

export interface ApiFootballTeamInfo {
  id: number;
  name: string;
}

export interface ApiFootballFixture {
  fixture: {
    id: number;
    date: string;
    status: { short: string; long: string };
  };
  league: ApiFootballLeagueInfo;
  teams: { home: ApiFootballTeamInfo; away: ApiFootballTeamInfo };
  goals: { home: number | null; away: number | null };
}

export interface ApiFootballEvent {
  time: { elapsed: number | null };
  team: { id: number; name: string };
  player: { id: number | null; name: string | null };
  type: string;
  detail: string;
}

export interface ApiFootballLineupPlayer {
  player: { id: number; name: string; number: number | null; pos: string | null };
}

export interface ApiFootballLineup {
  team: { id: number; name: string };
  formation: string | null;
  startXI: ApiFootballLineupPlayer[];
  substitutes: ApiFootballLineupPlayer[];
}

export interface ApiFootballLeagueSearchResult {
  league: { id: number; name: string; type: string };
  country: { name: string; code: string | null };
  seasons: Array<{
    year: number;
    start: string;
    end: string;
    current: boolean;
    coverage: {
      fixtures: { events: boolean; lineups: boolean; statistics_fixtures: boolean };
    };
  }>;
}

interface ApiEnvelope<T> {
  get: string;
  parameters: Record<string, string>;
  errors: Record<string, string> | unknown[];
  results: number;
  response: T;
}

export interface ApiFootballClientOptions {
  key?: string;
  fetchFn?: FetchFn;
  /** Intervalo mínimo entre requisições (ms). Padrão 6000; 0 nos testes. */
  minIntervalMs?: number;
  /** Teto diário usado pelo guarda local. Padrão 100 (plano gratuito). */
  dailyLimit?: number;
}

export interface ApiFootballClient {
  getFixtures(leagueId: number, season: number): Promise<ApiFootballFixture[]>;
  getFixtureEvents(fixtureId: number): Promise<ApiFootballEvent[]>;
  getFixtureLineups(fixtureId: number): Promise<ApiFootballLineup[]>;
  searchLeagues(query: string, season: number): Promise<ApiFootballLeagueSearchResult[]>;
  usage(now?: Date): ApiFootballUsage;
}

function defaultFetch(url: string, init?: { headers?: Record<string, string> }) {
  return fetch(url, { headers: init?.headers }) as unknown as Promise<{
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
  }>;
}

export function createApiFootballClient(
  opts: ApiFootballClientOptions = {},
): ApiFootballClient {
  const key = opts.key ?? process.env.API_FOOTBALL_KEY ?? '';
  if (!key) throw new ApiFootballNotConfigured();
  const fetchFn: FetchFn = opts.fetchFn ?? defaultFetch;
  const minIntervalMs = opts.minIntervalMs ?? API_FOOTBALL_MIN_INTERVAL_MS;
  const dailyLimit = opts.dailyLimit ?? API_FOOTBALL_DAILY_LIMIT;

  async function request<T>(path: string, params: Record<string, string | number>): Promise<T> {
    const now = new Date();
    const date = utcDateString(now);
    const entry = usageByDate.get(date) ?? { used: 0, remainingFromHeaders: null };
    if (entry.used >= dailyLimit) {
      throw new ApiFootballBudgetExhausted(entry.used, dailyLimit);
    }
    if (entry.remainingFromHeaders !== null && entry.remainingFromHeaders <= 0) {
      throw new ApiFootballBudgetExhausted(entry.used, dailyLimit);
    }
    // Throttle serializado: espera a vez + o intervalo mínimo desde a
    // última requisição. O `await` dentro do chain garante a ordem.
    const run = throttleChain.then(async () => {
      const waitMs = Math.max(0, lastRequestAtMs + minIntervalMs - Date.now());
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    });
    throttleChain = run.catch(() => undefined);
    await run;

    const url = new URL(`${API_FOOTBALL_BASE_URL}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    let res: Awaited<ReturnType<FetchFn>>;
    try {
      // A chave vai SÓ no header; nunca em log, URL ou mensagem de erro.
      res = await fetchFn(url.toString(), { headers: { 'x-apisports-key': key } });
    } catch (err) {
      throw new ApiFootballError(0, `falha de rede na API-Football: ${err instanceof Error ? err.message : String(err)}`);
    }
    lastRequestAtMs = Date.now();
    const entryAfter = usageByDate.get(date) ?? { used: 0, remainingFromHeaders: null };
    entryAfter.used += 1;
    const remainingHeader = res.headers.get('x-ratelimit-requests-remaining');
    if (remainingHeader !== null) {
      const n = Number.parseInt(remainingHeader, 10);
      if (Number.isFinite(n)) entryAfter.remainingFromHeaders = n;
    }
    usageByDate.set(date, entryAfter);
    if (!res.ok) {
      throw new ApiFootballError(
        res.status,
        `API-Football respondeu HTTP ${res.status} em ${path}`,
      );
    }
    const body = (await res.json()) as ApiEnvelope<T>;
    const errors = body.errors;
    const hasErrors =
      (Array.isArray(errors) && errors.length > 0) ||
      (errors !== null &&
        typeof errors === 'object' &&
        Object.keys(errors as Record<string, unknown>).length > 0);
    if (hasErrors) {
      // Mensagem da API SEM a chave (a API nunca a ecoa; mesmo assim,
      // só incluímos o campo `errors`, nunca headers).
      throw new ApiFootballError(res.status, `API-Football retornou erro: ${JSON.stringify(errors)}`);
    }
    return body.response;
  }

  return {
    getFixtures(leagueId, season) {
      return request<ApiFootballFixture[]>('/fixtures', { league: leagueId, season });
    },
    getFixtureEvents(fixtureId) {
      return request<ApiFootballEvent[]>('/fixtures/events', { fixture: fixtureId });
    },
    getFixtureLineups(fixtureId) {
      return request<ApiFootballLineup[]>('/fixtures/lineups', { fixture: fixtureId });
    },
    searchLeagues(query, season) {
      return request<ApiFootballLeagueSearchResult[]>('/leagues', { search: query, season });
    },
    usage(now) {
      return getApiFootballUsage(now, dailyLimit);
    },
  };
}
