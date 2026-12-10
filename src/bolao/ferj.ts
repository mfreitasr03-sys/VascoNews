// bolao/ferj.ts — cliente da FERJ (etapa B2.1, decisão de Marlon,
// 2026-12-09 ~23:22 -03).
//
// Contexto: a D2 foi SUPERADA. O plano gratuito da API-Football NÃO
// cobre a temporada 2027 do Carioca (erro da API na 1ª rodada manual
// do workflow: "Free plans do not have access to this season, try
// from 2022 to 2024" — 0 jogos). A fonte do Carioca 2027 passa a ser
// a FERJ, organizadora do campeonato: Central de Jogos,
// https://www.fferj.com.br/partidas — oficial, gratuita, sem login
// e sem chave. O cliente API-Football (src/bolao/api-football.ts)
// continua no lugar, sem uso pelo sync — ver docs/DECISOES.md (B2.1).
//
// O que a FERJ publica (verificado em 2026-12-10 ~02:24 UTC, texto
// real da página — ver relatório da investigação em
// workspace/goals/vasco-news-independent-news-aggregator/hidden_files/
// ferj-investigacao-2026-12-09.md):
//   - Central de Jogos com visão por dia e por mês, filtros por clube,
//     campeonato, gênero, série, categoria, ano, mês e dia; página
//     server-rendered (o conteúdo vem completo sem JS).
//   - Por jogo: hora (colada ao status quando há status —
//     "15:00ENCERRADO", sem espaço — ou só a hora, quando agendado),
//     competição/série, mandante, placar, visitante, estádio e links
//     de SÚMULA / BORDERÔ / VÍDEO. Linhas literais reais (05/12/2026):
//     "15:00ENCERRADO" / "ESTADUAL · PROFISSIONAL · B1" /
//     "Serrano F.C" / "1x a 0" / "Niteroiense Futebol Clube" /
//     "ESTÁDIO ATÍLIO MAROTTI". Agendado traz "xSem placar" (uma
//     linha, sem placar); encerrado com pênaltis traz sufixo
//     ("2x a 2PÊN. (4) x (5)" — vale o placar do tempo normal).
//     O estádio nem sempre vem em MAIÚSCULAS ("Rei Pelé Rio de
//     Janeiro", "Couto Pereira"). Regressão contra os snapshots
//     reais em test/fixtures/ferj-real-*.html — ver
//     test/bolao-ferj.test.ts (s).
//   - NÃO há API/JSON público nem RSS — só HTML (e a tabela oficial
//     em XLSX/PDF, cuja URL de 2027 ainda não existe). A leitura é
//     por parse do texto visível da página, com jsdom.
//
// Limites (respeitados aqui, não só documentados):
//   - 1 requisição por rodada fora da temporada (visão do mês — ver
//     fetchMonth): a rodada diária busca o mês corrente; nos 3
//     primeiros dias do mês, busca também o mês anterior (para não
//     perder resultados do fim do mês anterior se a rodada daquele
//     dia falhou).
//   - Em temporada (jan–mar), +7 requisições da visão por dia (ver
//     fetchDay): os 7 dias anteriores a hoje, para fechar o gap da
//     paginação da visão do mês (F7 — a página 1 só renderiza ~2–4
//     dias em janeiro; sem o backfill, um intervalo sem rodar maior
//     que isso perdia resultados). Total: até 8 requisições/dia em
//     temporada (9 nos dias 1–3, com o mês anterior junto). Fora da
//     temporada, segue 1/dia — não há jogo para recuperar.
//   - Leitura leve, com o User-Agent do projeto (VascoNewsBot, que
//     se identifica como agregador não-oficial — ver src/robots.ts).
//   - Sem retries: 403/429/5xx ou falha de rede encerram a rodada
//     com erro claro (o workflow diário tenta de novo no dia
//     seguinte). Se a FERJ bloquear, o erro diz isso — nunca se
//     insiste.
//   - robots.txt da FERJ NÃO EXISTE (404 em 2026-12-09): não há
//     proibição expressa via robots, mas também não há permissão
//     expressa; termos de uso não localizados. Por isso a leitura é
//     mínima (1x/dia), só de fatos (data, hora, placar — dados
//     públicos do campeonato), com identificação, e qualquer
//     bloqueio (403/429) é respeitado sem insistência. A FERJ lista
//     a Sportradar como parceira comercial de dados — ver
//     docs/DECISOES.md (B2.1).
//
// Fragilidade conhecida (não escondida): o parse depende do LAYOUT
// do texto da página. Se a FERJ mudar o layout, os blocos deixam de
// casar e a rodada registra `skipped_blocks` (blocos com cara de
// jogo que não puderam ser lidos) — e falha com erro claro quando
// NENHUM jogo válido é extraído de uma página que tinha blocos de
// jogo, ou quando NENHUM bloco é detectado em plena temporada
// (jan–mar — ver a guarda em src/bolao/sync-ferj.ts). Nada é escrito
// a partir de bloco malformado: bloco que não casa na estrutura é
// pulado e contado, nunca adivinhado. Limite do formato: a visão do
// mês só renderiza a página 1 (~7 dias mais recentes, "Página 1 de
// 10" no snapshot de nov/2026 — o total informado, 197 partidas, NÃO
// está no HTML); o backfill da visão por dia (F7 — os 7 dias
// anteriores a hoje, em temporada) cobre um intervalo sem rodar de
// até ~7 dias; além disso, resultados ainda podem ser perdidos — o
// workflow diário é a proteção, não o backfill.
// Os testes usam fixtures HTML sintéticas com as linhas REAIS da
// página (nunca rede ao vivo) + os snapshots reais da Central de
// Jogos como regressão — ver test/bolao-ferj.test.ts.

import { JSDOM } from 'jsdom';
import { userAgent } from '../robots.js';

/** Base da Central de Jogos da FERJ (domínio certo: dois Fs). */
export const FERJ_BASE_URL = 'https://www.fferj.com.br';

/** Timeout de cada fetch (a página é server-rendered e leve). */
export const FERJ_FETCH_TIMEOUT_MS = 20000;

/** Erro do cliente FERJ (HTTP não-OK, bloqueio ou falha de rede). */
export class FerjError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'FerjError';
  }
}

export type FerjMatchStatus = 'finished' | 'scheduled' | 'cancelled';

/** Um jogo lido da Central de Jogos (só fatos publicados pela FERJ). */
export interface FerjMatch {
  /** Data do jogo (AAAA-MM-DD, do cabeçalho do dia na página). */
  date: string;
  /** Hora do apito (HH:MM, BRT) — null enquanto a FERJ não divulga. */
  time: string | null;
  status: FerjMatchStatus;
  /** Rótulo da competição como a FERJ publica (ex.: "ESTADUAL · PROFISSIONAL · B1"). */
  competition: string;
  homeTeam: string;
  awayTeam: string;
  homeScore: number | null;
  awayScore: number | null;
  venue: string | null;
}

export interface FerjMonthPage {
  year: number;
  month: number;
  matches: FerjMatch[];
  /** Blocos com cara de jogo que não casaram na estrutura (layout mudou?). */
  skippedBlocks: number;
  /** Blocos bem formados de OUTRA competição (ignorados por desenho). */
  ignoredOtherCompetitions: number;
  requestsUsed: number;
}

export interface FerjUsage {
  /** Data UTC (AAAA-MM-DD) da contagem. */
  date: string;
  requests: number;
}

// Contagem por data UTC, compartilhada entre instâncias do cliente no
// mesmo processo (mesmo padrão do cliente da API-Football).
const usageByDate = new Map<string, number>();

function utcDateString(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Uso do dia (UTC) — para o resumo da sincronização e o status. */
export function getFerjUsage(now = new Date()): FerjUsage {
  const date = utcDateString(now);
  return { date, requests: usageByDate.get(date) ?? 0 };
}

/** Zera a contagem — SÓ para testes. */
export function resetFerjUsageForTests(): void {
  usageByDate.clear();
}

export type FerjFetchFn = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface FerjClientOptions {
  baseUrl?: string;
  fetchFn?: FerjFetchFn;
  /** Timeout por fetch (ms). Padrão 20000. */
  timeoutMs?: number;
  /** Filtro `genero` da Central de Jogos. Padrão 'MASCULINO'. */
  genero?: string;
  /** IDs de filtro da Central de Jogos (desconhecidos para o Carioca
   * 2027 até a FERJ cadastrá-lo — quando conhecidos, definir por env;
   * sem eles, a página vem sem filtro de campeonato e o rótulo da
   * competição decide — ver isCariocaSerieA). */
  campeonatoId?: number | null;
  serieId?: number | null;
  categoriaId?: number | null;
  /** Trecho exato esperado no rótulo da competição (env
   * BOLAO_FERJ_COMPETITION). Quando definido, SUBSTITUI a heurística
   * de isCariocaSerieA. */
  competition?: string;
}

export interface FerjClient {
  fetchMonth(year: number, month: number): Promise<FerjMonthPage>;
  /**
   * Visão por dia (backfill F7 — fecha o gap da paginação do mês):
   * 1 requisição por dia. A página tem a mesma estrutura da do mês
   * (cabeçalho do dia + blocos), então o parser é o mesmo.
   */
  fetchDay(year: number, month: number, day: number): Promise<FerjMonthPage>;
  usage(now?: Date): FerjUsage;
}

function defaultFetch(url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) {
  return fetch(url, { headers: init?.headers, signal: init?.signal }) as unknown as Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
  }>;
}

// ---------------------------------------------------------------------------
// Normalização de nomes (chave estável sem id público da FERJ)
// ---------------------------------------------------------------------------

/** Minúsculas, sem acento, sem pontuação — "C.R. Flamengo" → "c r flamengo". */
export function normalizeTeamName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Tokens que são só sigla/sufixo de clube — caem da chave canônica.
 * Inclui as formas em inglês ("sport", "club"): "Boavista Sport
 * Club" e "Boavista" têm de virar a mesma chave, senão a semente
 * ("Boavista") e a página ("Boavista Sport Club") duplicam o jogo. */
const TEAM_NAME_STOP_TOKENS = new Set([
  'saf',
  'fc',
  'cr',
  'ec',
  'sc',
  'se',
  'aa',
  'ac',
  'futebol',
  'clube',
  'esporte',
  'sociedade',
  'esportiva',
  'sport',
  'sports',
  'club',
]);

/**
 * Nome canônico para COMPARAÇÃO (não para exibição): normalizado e sem
 * os sufixos de clube. "Vasco da Gama S.A.F" e "Vasco da Gama" viram
 * o mesmo canônico ("vasco da gama"); "C.R Flamengo" e "Flamengo"
 * viram "flamengo". Tokens de 1 letra (iniciais como "C", "R", "S",
 * "A", "F") também caem — são abreviatura, não nome.
 */
export function canonicalTeamKey(name: string): string {
  return normalizeTeamName(name)
    .split(' ')
    .filter((t) => t.length > 1 && !TEAM_NAME_STOP_TOKENS.has(t))
    .join(' ');
}

/**
 * Chave estável de um jogo na FERJ (não há id público de partida):
 * `AAAA-MM-DD|mandante-canonico|visitante-canonico`. É a chave de
 * idempotência da sincronização FERJ dentro da edição (coluna
 * bolao_matches.ferj_key, UNIQUE por (edition_id, ferj_key)).
 */
export function buildFerjKey(date: string, homeTeam: string, awayTeam: string): string {
  return `${date}|${canonicalTeamKey(homeTeam)}|${canonicalTeamKey(awayTeam)}`;
}

// ---------------------------------------------------------------------------
// Guarda da competição (só o Carioca Série A profissional masculino)
// ---------------------------------------------------------------------------

/**
 * O rótulo da competição é do Carioca Série A profissional masculino?
 * Observado: a Série B1 vem como "ESTADUAL · PROFISSIONAL · B1" — por
 * analogia, a Série A deve vir como "ESTADUAL · PROFISSIONAL · SÉRIE A"
 * (o rótulo EXATO de 2027 ainda não foi visto: a FERJ só cadastra o
 * campeonato em janeiro — quando aparecer, confirmar e, se a heurística
 * errar, fixar o trecho exato em BOLAO_FERJ_COMPETITION).
 * A guarda exige ESTADUAL + PROFISSIONAL, recusa B1/B2/base/feminino e
 * exige "SÉRIE A" (ou o rótulo terminar em "· A").
 */
export function isCariocaSerieA(competitionLabel: string, expected?: string): boolean {
  const norm = normalizeTeamName(competitionLabel);
  if (expected) return norm.includes(normalizeTeamName(expected));
  if (!norm.includes('estadual') || !norm.includes('profissional')) return false;
  if (/\b(b1|b2|sub|feminino|base|futsal|beach|veterano|master)\b/.test(norm)) return false;
  // Fronteira de palavra: "SÉRIE A2" NÃO é Série A ("serie a"
  // seguido de "2" não tem fronteira — o \b depois de "a" falha).
  if (/\bserie a\b/.test(norm)) return true;
  return /(^|\s)a$/.test(norm);
}

// ---------------------------------------------------------------------------
// Extração do texto visível (jsdom — sem depender de classes do layout)
// ---------------------------------------------------------------------------

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'DT', 'DD',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3',
  'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
  'BR',
]);

/**
 * Linhas do texto visível do documento. Quebra de linha SÓ em
 * elementos de bloco (div, h3, p, ...) — nunca em spans inline, para
 * não partir nome de time nem placar no meio. Scripts, estilos e
 * imagens não contribuem com texto. O resultado reproduz o layout
 * observado na Central de Jogos: cabeçalho do dia, hora, competição,
 * mandante, placar, visitante, estádio.
 */
export function visibleTextLines(doc: Document): string[] {
  const lines: string[] = [];
  let current = '';
  const flush = (): void => {
    const t = current.trim().replace(/\s+/g, ' ');
    if (t) lines.push(t);
    current = '';
  };
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      current += (node as Text).data;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'NOSCRIPT') return;
    const isBlock = BLOCK_TAGS.has(el.tagName);
    if (isBlock) flush();
    for (const child of Array.from(el.childNodes)) walk(child);
    if (isBlock) flush();
  };
  if (doc.body) walk(doc.body);
  flush();
  return lines;
}

// ---------------------------------------------------------------------------
// Parser do texto da Central de Jogos (puro — sem rede)
// ---------------------------------------------------------------------------

const MONTHS_PT: Record<string, number> = {
  janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
  julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
};

const DAY_HEADING_RE =
  /^(SEGUNDA|TERÇA|QUARTA|QUINTA|SEXTA|SÁBADO|DOMINGO)(?:-FEIRA)?,\s*(\d{1,2})\s+DE\s+([A-ZÀ-Ú]+)\s*$/i;
// Hora colada ao status, sem espaço ("15:00ENCERRADO") — o espaço
// entre hora e status é OPCIONAL (agendado traz só a hora).
const TIME_RE = /^(\d{1,2}):(\d{2})(?:\s*([A-ZÀ-Ú]+))?\s*$/;
const SCORE_LINE_RE = /^(\d{1,2})\s+(\d{1,2})$/;
/** Placar real: "1x a 0" / "2x a 2" / "2x a 2PÊN. (4) x (5)" — o
 * sufixo de pênaltis é opcional e ignorado (vale o tempo normal). */
const SCORE_REAL_RE = /^(\d{1,2})x a (\d{1,2})(?:\s*PÊN\.\s*\(\d+\)\s*x\s*\(\d+\))?\s*$/;
/** Agendado sem placar: uma linha só, "xSem placar" — é ausência de
 * placar, NUNCA nome de time nem visitante. */
const NO_SCORE_RE = /^x\s*Sem placar$/i;
const PURE_NUMBER_RE = /^\d{1,2}$/;
const MATCH_COUNT_RE = /^\d+\s+jogos?$/i;
/** Linhas de link após o jogo (SÚMULA / OFÍCIO / BORDERÔ / VÍDEO) —
 * nunca são estádio. */
const VENUE_LINK_PREFIX_RE = /^(SÚMULA|OFÍCIO|BORDERÔ|VÍDEO)\b/;
/** Placar realista: acima de 15 num lado é erro de parse, não jogo. */
const MAX_PLAUSIBLE_SCORE = 15;

const FERJ_STATUS: Record<string, FerjMatchStatus> = {
  ENCERRADO: 'finished',
  AGENDADO: 'scheduled',
  ADIADO: 'cancelled',
  CANCELADO: 'cancelled',
  SUSPENSO: 'cancelled',
  INTERROMPIDO: 'cancelled',
};

function isTeamNameLine(line: string): boolean {
  if (!line || line.length < 2 || line.length > 60) return false;
  if (line.includes('·')) return false;
  // Linha com cara de placar NUNCA é time — sem isso, a linha do
  // placar ("1x a 0", "xSem placar") seria lida como visitante e o
  // sync faria upsert de lixo.
  if (SCORE_LINE_RE.test(line) || SCORE_REAL_RE.test(line) || NO_SCORE_RE.test(line)) return false;
  if (TIME_RE.test(line) || DAY_HEADING_RE.test(line)) return false;
  if (MATCH_COUNT_RE.test(line)) return false;
  return /^[\p{L}\p{N}][\p{L}\p{N} .'\-()/&]*$/u.test(line);
}

function parseDayHeading(line: string, year: number, month: number): string | null {
  const m = line.match(DAY_HEADING_RE);
  if (!m) return null;
  const day = Number.parseInt(m[2], 10);
  const monthName = normalizeTeamName(m[3]);
  const monthNum = MONTHS_PT[monthName];
  if (!monthNum || day < 1 || day > 31) return null;
  // Cabeçalho de mês vizinho na virada do ano (ex.: a visão de
  // dezembro mostrando 1º de janeiro): ajusta o ano.
  let y = year;
  if (month === 12 && monthNum === 1) y = year + 1;
  if (month === 1 && monthNum === 12) y = year - 1;
  const mm = String(monthNum).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${y}-${mm}-${dd}`;
}

interface ParsedBlock {
  match: FerjMatch | null;
  /** 'ok' | 'ignored' (outra competição) | 'skipped' (malformado). */
  kind: 'ok' | 'ignored' | 'skipped';
  /** Índice da próxima linha a processar. */
  nextIndex: number;
}

function parseBlock(
  lines: string[],
  start: number,
  date: string,
  competition?: string,
): ParsedBlock {
  const timeLine = lines[start];
  const tm = timeLine.match(TIME_RE);
  if (!tm) return { match: null, kind: 'skipped', nextIndex: start + 1 };
  const hour = Number.parseInt(tm[1], 10);
  const minute = Number.parseInt(tm[2], 10);
  if (hour > 23 || minute > 59) return { match: null, kind: 'skipped', nextIndex: start + 1 };
  const statusWord = tm[3] ? tm[3].toUpperCase() : null;
  const status: FerjMatchStatus = statusWord ? (FERJ_STATUS[statusWord] ?? 'scheduled') : 'scheduled';
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  // Linha da competição: tem que ter o "·" (é o que a distingue do
  // nome do time). Sem ela, o bloco não casa — pulado e contado.
  let j = start + 1;
  const competitionLine = lines[j];
  if (!competitionLine || !competitionLine.includes('·')) {
    return { match: null, kind: 'skipped', nextIndex: start + 1 };
  }
  j += 1;

  const homeTeam = lines[j];
  if (!homeTeam || !isTeamNameLine(homeTeam)) {
    return { match: null, kind: 'skipped', nextIndex: start + 1 };
  }
  j += 1;

  // Placar: o formato REAL é "Nx a M" ("1x a 0", "2x a 2", com
  // sufixo de pênaltis opcional "PÊN. (4) x (5)" — ignorado, vale o
  // tempo normal). Agendado traz "xSem placar" — consome a linha e
  // segue sem placar (nunca vira visitante). Os formatos antigos
  // ("1 0" numa linha, "1" / "0" em duas) nunca ocorrem na página
  // real, mas seguem aceitos como fallback.
  // Uma linha com um número só ("10") NÃO é placar — é ambíguo e o
  // bloco é pulado em vez de adivinhado.
  let homeScore: number | null = null;
  let awayScore: number | null = null;
  const scoreLine = lines[j];
  if (scoreLine) {
    const realScore = scoreLine.match(SCORE_REAL_RE);
    if (realScore) {
      if (status !== 'finished') {
        // Placar num jogo que não está encerrado: layout estranho —
        // pula em vez de registrar um resultado que não existe.
        return { match: null, kind: 'skipped', nextIndex: start + 1 };
      }
      homeScore = Number.parseInt(realScore[1], 10);
      awayScore = Number.parseInt(realScore[2], 10);
      j += 1;
    } else if (NO_SCORE_RE.test(scoreLine)) {
      j += 1;
    } else {
      const sm = scoreLine.match(SCORE_LINE_RE);
      if (sm) {
        if (status !== 'finished') {
          // Placar num jogo que não está encerrado: layout estranho —
          // pula em vez de registrar um resultado que não existe.
          return { match: null, kind: 'skipped', nextIndex: start + 1 };
        }
        homeScore = Number.parseInt(sm[1], 10);
        awayScore = Number.parseInt(sm[2], 10);
        j += 1;
      } else if (PURE_NUMBER_RE.test(scoreLine)) {
        // Número isolado onde o placar deveria estar: só vale como
        // placar em duas linhas ("1" / "0"). Sem o segundo número, o
        // bloco é pulado — "10" sozinho não é placar e não pode virar
        // visitante (senão o jogo seria registrado com placar nulo e o
        // visitante errado).
        if (lines[j + 1] && PURE_NUMBER_RE.test(lines[j + 1])) {
          if (status !== 'finished') {
            return { match: null, kind: 'skipped', nextIndex: start + 1 };
          }
          homeScore = Number.parseInt(scoreLine, 10);
          awayScore = Number.parseInt(lines[j + 1], 10);
          j += 2;
        } else {
          return { match: null, kind: 'skipped', nextIndex: start + 1 };
        }
      }
    }
  }
  if (
    (homeScore !== null && homeScore > MAX_PLAUSIBLE_SCORE) ||
    (awayScore !== null && awayScore > MAX_PLAUSIBLE_SCORE)
  ) {
    return { match: null, kind: 'skipped', nextIndex: start + 1 };
  }

  const awayTeam = lines[j];
  if (!awayTeam || !isTeamNameLine(awayTeam)) {
    return { match: null, kind: 'skipped', nextIndex: start + 1 };
  }
  if (normalizeTeamName(awayTeam) === normalizeTeamName(homeTeam)) {
    return { match: null, kind: 'skipped', nextIndex: start + 1 };
  }
  j += 1;

  // Estádio (opcional): linha após o visitante que não é hora,
  // cabeçalho, placar nem link (SÚMULA/OFÍCIO/BORDERÔ/VÍDEO). O
  // estádio nem sempre vem em MAIÚSCULAS na página real ("Rei Pelé
  // Rio de Janeiro", "Couto Pereira") — por isso aceita título
  // também, desde que a linha tenha cara de nome.
  let venue: string | null = null;
  const venueLine = lines[j];
  if (
    venueLine &&
    !TIME_RE.test(venueLine) &&
    !DAY_HEADING_RE.test(venueLine) &&
    !SCORE_REAL_RE.test(venueLine) &&
    !NO_SCORE_RE.test(venueLine) &&
    !VENUE_LINK_PREFIX_RE.test(venueLine) &&
    isTeamNameLine(venueLine)
  ) {
    venue = venueLine;
    j += 1;
  }

  const match: FerjMatch = {
    date,
    time,
    status,
    competition: competitionLine,
    homeTeam,
    awayTeam,
    homeScore,
    awayScore,
    venue,
  };
  if (!isCariocaSerieA(competitionLine, competition)) {
    return { match: null, kind: 'ignored', nextIndex: j };
  }
  return { match, kind: 'ok', nextIndex: j };
}

/**
 * Extrai os jogos da Central de Jogos a partir do HTML da página.
 * `year`/`month` são o mês pedido na URL (o cabeçalho do dia não traz
 * o ano). Bloco malformado é pulado e contado em `skippedBlocks` —
 * nunca adivinhado; jogo de outra competição é contado em
 * `ignoredOtherCompetitions`.
 */
export function parseFerjMatchesPage(
  html: string,
  opts: { year: number; month: number; competition?: string },
): Omit<FerjMonthPage, 'requestsUsed'> {
  let dom: JSDOM;
  try {
    dom = new JSDOM(html, { url: `${FERJ_BASE_URL}/partidas` });
  } catch {
    return {
      year: opts.year,
      month: opts.month,
      matches: [],
      skippedBlocks: 0,
      ignoredOtherCompetitions: 0,
    };
  }
  const lines = visibleTextLines(dom.window.document);
  const matches: FerjMatch[] = [];
  let skippedBlocks = 0;
  let ignoredOtherCompetitions = 0;
  let currentDate: string | null = null;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const headingDate = parseDayHeading(line, opts.year, opts.month);
    if (headingDate) {
      currentDate = headingDate;
      i += 1;
      continue;
    }
    if (TIME_RE.test(line) && currentDate) {
      const block = parseBlock(lines, i, currentDate, opts.competition);
      if (block.kind === 'ok' && block.match) matches.push(block.match);
      if (block.kind === 'skipped') skippedBlocks += 1;
      if (block.kind === 'ignored') ignoredOtherCompetitions += 1;
      i = block.nextIndex;
      continue;
    }
    i += 1;
  }
  return {
    year: opts.year,
    month: opts.month,
    matches,
    skippedBlocks,
    ignoredOtherCompetitions,
  };
}

// ---------------------------------------------------------------------------
// Cliente HTTP (visão do mês + visão por dia — 1 requisição por página)
// ---------------------------------------------------------------------------

export function createFerjClient(opts: FerjClientOptions = {}): FerjClient {
  const baseUrl = (opts.baseUrl ?? FERJ_BASE_URL).replace(/\/$/, '');
  const fetchFn: FerjFetchFn = opts.fetchFn ?? defaultFetch;
  const timeoutMs = opts.timeoutMs ?? FERJ_FETCH_TIMEOUT_MS;
  const genero = opts.genero ?? 'MASCULINO';

  function buildMonthUrl(year: number, month: number): string {
    const url = new URL(`${baseUrl}/partidas`);
    url.searchParams.set('visao', 'mes');
    url.searchParams.set('mes', String(month));
    url.searchParams.set('ano', String(year));
    url.searchParams.set('genero', genero);
    if (opts.campeonatoId != null) url.searchParams.set('campeonatoId', String(opts.campeonatoId));
    if (opts.serieId != null) url.searchParams.set('serieId', String(opts.serieId));
    if (opts.categoriaId != null) url.searchParams.set('categoriaId', String(opts.categoriaId));
    return url.toString();
  }

  function buildDayUrl(year: number, month: number, day: number): string {
    // Visão por dia (backfill F7): mesmo padrão da do mês, com
    // `visao=dia` + `dia` — sem `tab` (a página sem filtro de aba
    // traz agendados e encerrados; verificado ao vivo em 2026-12-10
    // na página do dia 10/12/2026) e sem ids de filtro (ainda
    // desconhecidos para 2027 — ver F6 em docs/DECISOES.md).
    const url = new URL(`${baseUrl}/partidas`);
    url.searchParams.set('visao', 'dia');
    url.searchParams.set('dia', String(day));
    url.searchParams.set('mes', String(month));
    url.searchParams.set('ano', String(year));
    url.searchParams.set('genero', genero);
    if (opts.campeonatoId != null) url.searchParams.set('campeonatoId', String(opts.campeonatoId));
    if (opts.serieId != null) url.searchParams.set('serieId', String(opts.serieId));
    if (opts.categoriaId != null) url.searchParams.set('categoriaId', String(opts.categoriaId));
    return url.toString();
  }

  async function fetchPage(url: string, year: number, month: number): Promise<FerjMonthPage> {
    let res: Awaited<ReturnType<FerjFetchFn>>;
    try {
      res = await fetchFn(url, {
        headers: {
          'User-Agent': userAgent(),
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Sem retry: falha de rede encerra a rodada com erro claro; o
      // workflow diário tenta de novo amanhã.
      throw new FerjError(
        0,
        `falha de rede na FERJ (${url}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const date = utcDateString(new Date());
    usageByDate.set(date, (usageByDate.get(date) ?? 0) + 1);
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) {
        throw new FerjError(
          res.status,
          `FERJ bloqueou/limitou a requisicao (HTTP ${res.status} em /partidas); sem retry — a rodada para e tenta de novo amanha`,
        );
      }
      throw new FerjError(res.status, `FERJ respondeu HTTP ${res.status} em /partidas`);
    }
    const html = await res.text();
    const parsed = parseFerjMatchesPage(html, { year, month, competition: opts.competition });
    return { ...parsed, requestsUsed: 1 };
  }

  async function fetchMonth(year: number, month: number): Promise<FerjMonthPage> {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new FerjError(0, `ano invalido para a FERJ: ${year}`);
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new FerjError(0, `mes invalido para a FERJ: ${month}`);
    }
    return fetchPage(buildMonthUrl(year, month), year, month);
  }

  async function fetchDay(year: number, month: number, day: number): Promise<FerjMonthPage> {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new FerjError(0, `ano invalido para a FERJ: ${year}`);
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new FerjError(0, `mes invalido para a FERJ: ${month}`);
    }
    const daysInMonth = new Date(year, month, 0).getDate();
    if (!Number.isInteger(day) || day < 1 || day > daysInMonth) {
      throw new FerjError(0, `dia invalido para a FERJ: ${day}/${month}/${year}`);
    }
    return fetchPage(buildDayUrl(year, month, day), year, month);
  }

  return {
    fetchMonth,
    fetchDay,
    usage(now) {
      return getFerjUsage(now);
    },
  };
}
