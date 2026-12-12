// bolao-ferj.test.ts — jogos e resultados via FERJ (etapa B2.1,
// migration 014). Teste REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b2.test.ts). Se o banco não estiver acessível,
// o bloco de integração é pulado com aviso; os testes unitários
// (parser, cliente, rodadas) rodam sempre.
//
// O que é pinado aqui:
//   (a) parser: visão do mês 2027-01 — 5 jogos Série A (3 agendados,
//       1 encerrado com placar, 1 adiado), 1 bloco malformado pulado
//       e 1 jogo de outra competição ignorado;
//   (b) parser: dia real 05/12/2026 (linhas literais da FERJ) —
//       0 jogos Série A, 1 ignorado (B1), 0 pulados;
//   (c) parser: dia real 10/12/2026 (linhas literais, com
//       "xSem placar") — 0 jogos, 1 ignorado (base SUB-16), 0 pulados;
//   (d) parser: placar em duas linhas ("1" / "0") é lido (fallback);
//   (e) parser: placar ambíguo numa linha só ("10") NÃO é lido — o
//       bloco é pulado em vez de adivinhado;
//   (f) nomes: normalização/canônico — "Vasco da Gama S.A.F" e
//       "Vasco da Gama" têm a mesma chave; ferj_key estável;
//   (g) guarda da competição: Série A aceita; B1/B2/A2/base/feminino
//       recusados; override por trecho exato;
//   (h) rodadas: janelas da Taça Guanabara; mata-mata vira 7, 8, 9...
//       na ordem das datas; data longe de tudo vira null; jogo de
//       grupo remarcado para até 3 dias depois da última janela
//       mantém a rodada 6 (F4) e não desloca o mata-mata;
//   (i) cliente: URL da visão do mês + User-Agent do projeto;
//       403 vira FerjError de bloqueio (sem retry); falha de rede
//       vira FerjError status 0; uso contado (1 requisição);
//   (x) cliente: URL da visão por dia (fetchDay) + dia inválido
//       recusado antes de qualquer fetch;
//   (j) kickoffIso: data+hora → ISO em -03:00; sem hora → null;
//   (k) migration 014 aplica 2x: kickoff_at anulável, colunas
//       kickoff_date/ferj_key/venue, índice UNIQUE por edição+chave;
//   (l) sync com fake: semente cria os 6 jogos do Vasco (sem hora,
//       com data da rodada) — e SÓ na edição Carioca 2027;
//   (m) sync idempotente: 2ª rodada não duplica nada e não conta
//       re-toque da semente como upsert (F5: 2ª rodada conta 0);
//   (n) sync com a página de janeiro: preenche horas, registra o
//       resultado (Boavista 1 x 2 Vasco, result_source='ferj') e
//       cancela o adiado — sem duplicar a semente (re-toque da
//       semente conta 0 — F5);
//   (o) reconciliação de data: jogo publicado 1 dia depois da data
//       da semente corrige a linha existente (sem duplicar);
//   (p) semente NÃO dispara para outra edição; página vazia completa
//       ok com 0 jogos (fora da temporada);
//   (q) layout mudou (blocos com cara de jogo, nenhum válido) →
//       ok=false com erro claro e nada escrito;
//   (r) HTTP: 503/401/202/409 + status com resumo FERJ e
//       ferj_usage_today;
//   (s) REGRESSÃO — snapshots REAIS da Central de Jogos (cópias
//       byte a byte em test/fixtures/ferj-real-*.html): mês 11/2026
//       tem 21 blocos renderizados (0 Série A, 21 ignorados, 0
//       pulados), mês 12/2026 tem 1 agendado (ignorado) e o dia
//       05/12/2026 tem 1 encerrado B1 (ignorado) — o parser NÃO pode
//       voltar a 0/0/0 nessas páginas;
//   (t) REGRESSÃO — snapshots reais com override de competição:
//       extrai jogos reais (Brasileiro 0x2, B1 1x0, agendado sem
//       placar, pênaltis 2x2, estádio em título);
//   (u) parser: "xSem placar" nunca vira visitante; sufixo de
//       pênaltis ("2x a 2PÊN. (4) x (5)") vale o tempo normal;
//   (v) sync: 0 blocos em temporada (jan–mar) falha alto; 0 blocos
//       fora da temporada completa ok; blocos só-ignorados em
//       temporada completam ok.
//   (w) F7 — backfill por dia: resultado fora da página 1 do mês é
//       recuperado pela visão do dia (7 dias anteriores a hoje, em
//       temporada); falha num dia isolado não derruba a rodada.
//
// Nenhum teste aqui faz rede real: o cliente é stubado (fetch
// injetado) ou substituído por fake via setBolaoFerjSyncClient. As
// fixtures HTML sintéticas usam as linhas LITERAIS da Central de
// Jogos (hora colada ao status, placar "Nx a M", "xSem placar") —
// nunca usar como prova de cobertura real; a prova ao vivo é a
// rodada diária do workflow (o sync lê a página real 1x/dia). Os
// snapshots reais (s)/(t) são a prova de que o parser lê a página
// REAL — mas a página do mês só renderiza a página 1 (~7 dias mais
// recentes; o total informado, 197 partidas em nov/2026, NÃO está
// no HTML), por isso (s) conta os 21 blocos renderizados, não 197.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import {
  createFerjClient,
  parseFerjMatchesPage,
  buildFerjKey,
  canonicalTeamKey,
  normalizeTeamName,
  isCariocaSerieA,
  getFerjUsage,
  resetFerjUsageForTests,
  FerjError,
  type FerjClient,
  type FerjMatch,
  type FerjMonthPage,
  type FerjUsage,
  type FerjFetchFn,
} from '../src/bolao/ferj.js';
import {
  syncBolaoFerj,
  setBolaoFerjSyncClient,
  roundForDate,
  assignFerjRounds,
  kickoffIso,
  FERJ_SEED_FIXTURES_2027,
} from '../src/bolao/sync-ferj.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

process.env.INGEST_TOKEN = 'token-falso-teste-ferj';

const FIXTURES_DIR = path.resolve(process.cwd(), 'test', 'fixtures');

function loadFixture(file: string): string {
  return readFileSync(path.join(FIXTURES_DIR, file), 'utf8');
}

const JAN_2027_HTML = () => loadFixture('ferj-partidas-mes-2027-01.html');
const DAY_2026_12_05_HTML = () => loadFixture('ferj-partidas-dia-2026-12-05.html');
const DAY_2026_12_10_HTML = () => loadFixture('ferj-partidas-dia-2026-12-10.html');
// Snapshots REAIS da Central de Jogos (cópias byte a byte das
// páginas baixadas em 2026-12-10 ~03:11 -03 — ver auditoria da PR
// #32, rodada 1). A página do mês só renderiza a página 1.
const REAL_MES_2026_11_HTML = () => loadFixture('ferj-real-mes-2026-11.html');
const REAL_MES_2026_12_HTML = () => loadFixture('ferj-real-mes-2026-12.html');
const REAL_DIA_2026_12_05_HTML = () => loadFixture('ferj-real-dia-2026-12-05.html');

/** Fake do cliente da FERJ: serve páginas HTML (parse real) e conta chamadas. */
class FakeFerjClient implements FerjClient {
  calls: Array<{ year: number; month: number }> = [];
  dayCalls: Array<{ year: number; month: number; day: number }> = [];
  used = 0;
  constructor(
    private opts: {
      /** HTML por mês ('AAAA-M'). Mês sem entrada = página vazia. */
      pages?: Record<string, string>;
      /** HTML por dia ('AAAA-M-D'). Dia sem entrada = página vazia. */
      dayPages?: Record<string, string>;
      /** Dias ('AAAA-M-D') em que fetchDay falha (backfill F7). */
      dayFails?: Record<string, string>;
      /** Quando setado, fetchMonth aguarda este deferred (teste do 409). */
      fetchGate?: Promise<void>;
    } = {},
  ) {}

  usage(): FerjUsage {
    return { date: '2027-01-12', requests: this.used };
  }

  async fetchMonth(year: number, month: number): Promise<FerjMonthPage> {
    this.calls.push({ year, month });
    this.used += 1;
    if (this.opts.fetchGate) await this.opts.fetchGate;
    const html = this.opts.pages?.[`${year}-${month}`];
    if (!html) {
      return {
        year, month, matches: [], skippedBlocks: 0,
        ignoredOtherCompetitions: 0, requestsUsed: 1,
      };
    }
    const parsed = parseFerjMatchesPage(html, { year, month });
    return { ...parsed, requestsUsed: 1 };
  }

  async fetchDay(year: number, month: number, day: number): Promise<FerjMonthPage> {
    this.dayCalls.push({ year, month, day });
    this.used += 1;
    const key = `${year}-${month}-${day}`;
    if (this.opts.dayFails?.[key]) {
      throw new FerjError(0, this.opts.dayFails[key]);
    }
    const html = this.opts.dayPages?.[key];
    if (!html) {
      return {
        year, month, matches: [], skippedBlocks: 0,
        ignoredOtherCompetitions: 0, requestsUsed: 1,
      };
    }
    const parsed = parseFerjMatchesPage(html, { year, month });
    return { ...parsed, requestsUsed: 1 };
  }
}

// ---------------------------------------------------------------------------
// Testes unitários (sem banco)
// ---------------------------------------------------------------------------

describe('bolão B2.1 — parser FERJ (sem rede)', () => {
  it('(a) visão do mês 2027-01: 5 jogos Série A, 1 pulado, 1 ignorado', () => {
    const page = parseFerjMatchesPage(JAN_2027_HTML(), { year: 2027, month: 1 });
    expect(page.matches.length).toBe(5);
    expect(page.skippedBlocks).toBe(1);
    expect(page.ignoredOtherCompetitions).toBe(1);

    const [botaNova, vascoMad, boavistaVasco, vascoBota, fluVasco] = page.matches;
    expect(botaNova).toMatchObject({
      date: '2027-01-13', time: '19:00', status: 'scheduled',
      competition: 'ESTADUAL · PROFISSIONAL · SÉRIE A',
      homeTeam: 'Botafogo F.R', awayTeam: 'Nova Iguaçu F.C',
      homeScore: null, awayScore: null, venue: 'ESTÁDIO NILTON SANTOS',
    });
    expect(vascoMad).toMatchObject({
      date: '2027-01-13', time: '21:00', status: 'scheduled',
      homeTeam: 'Vasco da Gama S.A.F', awayTeam: 'Madureira Esporte Clube',
      venue: 'SÃO JANUÁRIO',
    });
    expect(boavistaVasco).toMatchObject({
      date: '2027-01-17', time: '16:00', status: 'finished',
      homeTeam: 'Boavista Sport Club', awayTeam: 'Vasco da Gama S.A.F',
      homeScore: 1, awayScore: 2, venue: 'ESTÁDIO ELCYR RESENDE',
    });
    expect(vascoBota).toMatchObject({
      date: '2027-01-20', time: '21:30', status: 'scheduled',
      homeTeam: 'Vasco da Gama S.A.F', awayTeam: 'Botafogo F.R',
    });
    expect(fluVasco).toMatchObject({
      date: '2027-01-24', time: '18:30', status: 'cancelled',
      homeTeam: 'Fluminense F.C', awayTeam: 'Vasco da Gama S.A.F',
      venue: 'MARACANÃ',
    });
  });

  it('(b) dia real 05/12/2026: B1 ignorado, 0 jogos Série A, 0 pulados', () => {
    const page = parseFerjMatchesPage(DAY_2026_12_05_HTML(), { year: 2026, month: 12 });
    expect(page.matches).toEqual([]);
    expect(page.skippedBlocks).toBe(0);
    expect(page.ignoredOtherCompetitions).toBe(1);
  });

  it('(c) dia real 10/12/2026: base ignorada, 0 jogos, 0 pulados', () => {
    const page = parseFerjMatchesPage(DAY_2026_12_10_HTML(), { year: 2026, month: 12 });
    expect(page.matches).toEqual([]);
    expect(page.skippedBlocks).toBe(0);
    expect(page.ignoredOtherCompetitions).toBe(1);
  });

  it('(d) placar em duas linhas ("1" / "0") é lido', () => {
    const html = `<html><body><h3>SÁBADO, 5 DE DEZEMBRO</h3><div>
      <div>15:00 ENCERRADO</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Serrano F.C</div><div>1</div><div>0</div>
      <div>Niteroiense Futebol Clube</div>
      <div>ESTÁDIO ATÍLIO MAROTTI</div></div></body></html>`;
    const page = parseFerjMatchesPage(html, { year: 2026, month: 12 });
    expect(page.matches.length).toBe(1);
    expect(page.matches[0]).toMatchObject({
      date: '2026-12-05', status: 'finished', homeScore: 1, awayScore: 0,
    });
    expect(page.skippedBlocks).toBe(0);
  });

  it('(e) placar ambíguo numa linha só ("10") NÃO é lido — bloco pulado', () => {
    const html = `<html><body><h3>SÁBADO, 5 DE DEZEMBRO</h3><div>
      <div>15:00 ENCERRADO</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Serrano F.C</div><div>10</div>
      <div>Niteroiense Futebol Clube</div>
      <div>ESTÁDIO ATÍLIO MAROTTI</div></div></body></html>`;
    const page = parseFerjMatchesPage(html, { year: 2026, month: 12 });
    expect(page.matches).toEqual([]);
    expect(page.skippedBlocks).toBe(1);
  });

  it('(f) nomes: mesma chave canônica com ou sem sufixo; ferj_key estável', () => {
    expect(normalizeTeamName('C.R. Flamengo')).toBe('c r flamengo');
    expect(canonicalTeamKey('Vasco da Gama S.A.F')).toBe('vasco da gama');
    expect(canonicalTeamKey('Vasco da Gama')).toBe('vasco da gama');
    expect(canonicalTeamKey('C.R Flamengo')).toBe('flamengo');
    expect(canonicalTeamKey('Flamengo')).toBe('flamengo');
    expect(canonicalTeamKey('Serrano F.C')).toBe('serrano');
    expect(canonicalTeamKey('Niteroiense Futebol Clube')).toBe('niteroiense');
    // Regressão: "Boavista Sport Club" (página) e "Boavista" (semente)
    // têm de casar — sem isso o sync duplicava o jogo (B2.1, teste (n)).
    expect(canonicalTeamKey('Boavista Sport Club')).toBe('boavista');
    expect(buildFerjKey('2027-01-13', 'Vasco da Gama S.A.F', 'Madureira Esporte Clube')).toBe(
      buildFerjKey('2027-01-13', 'Vasco da Gama', 'Madureira'),
    );
    expect(buildFerjKey('2027-01-13', 'Vasco da Gama', 'Madureira')).toBe(
      '2027-01-13|vasco da gama|madureira',
    );
  });

  it('(g) guarda da competição: Série A aceita; resto recusado; override', () => {
    expect(isCariocaSerieA('ESTADUAL · PROFISSIONAL · SÉRIE A')).toBe(true);
    expect(isCariocaSerieA('ESTADUAL · PROFISSIONAL · B1')).toBe(false);
    expect(isCariocaSerieA('ESTADUAL · PROFISSIONAL · B2')).toBe(false);
    // Regressão (F3): "SÉRIE A2" NÃO é Série A — o includes('serie a')
    // antigo aceitava (falso positivo confirmado na auditoria).
    expect(isCariocaSerieA('ESTADUAL · PROFISSIONAL · SÉRIE A2')).toBe(false);
    expect(isCariocaSerieA('ESTADUAL · SUB-20 · A2')).toBe(false);
    expect(isCariocaSerieA('GUILHERME EMBRY · SUB-16 · BASE')).toBe(false);
    expect(isCariocaSerieA('ESTADUAL · FEMININO · SÉRIE A')).toBe(false);
    expect(isCariocaSerieA('COPA RIO · PROFISSIONAL')).toBe(false);
    expect(isCariocaSerieA('QUALQUER COISA', 'ESTADUAL · PROFISSIONAL · SÉRIE A')).toBe(false);
    expect(
      isCariocaSerieA('ESTADUAL · PROFISSIONAL · SÉRIE A', 'ESTADUAL · PROFISSIONAL · SÉRIE A'),
    ).toBe(true);
  });

  it('(h) rodadas: janelas da Taça Guanabara; mata-mata 7, 8, 9...; longe vira null', () => {
    expect(roundForDate('2027-01-13')).toBe(1);
    expect(roundForDate('2027-01-14')).toBe(1);
    expect(roundForDate('2027-01-17')).toBe(2);
    expect(roundForDate('2027-01-20')).toBe(3);
    expect(roundForDate('2027-01-24')).toBe(4);
    expect(roundForDate('2027-01-31')).toBe(5);
    expect(roundForDate('2027-02-06')).toBe(6);
    expect(roundForDate('2027-01-15')).toBe(1); // remarcado, até 3 dias da janela
    expect(roundForDate('2026-12-05')).toBeNull(); // longe de tudo
    // F4: jogo de grupo remarcado para depois do fim da última janela
    // (08–10/02) mantém a rodada 6 — não vira mata-mata 7+.
    expect(roundForDate('2027-02-08')).toBe(6);
    expect(roundForDate('2027-02-10')).toBe(6);
    // 4 dias depois do fim da janela: já é mata-mata.
    expect(roundForDate('2027-02-11')).toBe(7);
    expect(roundForDate('2027-02-21', ['2027-02-21', '2027-03-07'])).toBe(7);
    const matches = [
      { date: '2027-03-07', homeTeam: 'A', awayTeam: 'B' },
      { date: '2027-02-27', homeTeam: 'C', awayTeam: 'D' },
      { date: '2027-01-13', homeTeam: 'Vasco da Gama', awayTeam: 'Madureira' },
      // F4: remarcado da rodada 6 para 08/02 — mantém 6 e não desloca
      // o mata-mata (27/02 segue 7, 07/03 segue 8).
      { date: '2027-02-08', homeTeam: 'E', awayTeam: 'F' },
    ] as unknown as FerjMatch[];
    const rounds = assignFerjRounds(matches);
    expect(rounds.get(buildFerjKey('2027-01-13', 'Vasco da Gama', 'Madureira'))).toBe(1);
    expect(rounds.get(buildFerjKey('2027-02-08', 'E', 'F'))).toBe(6);
    expect(rounds.get(buildFerjKey('2027-02-27', 'C', 'D'))).toBe(7);
    expect(rounds.get(buildFerjKey('2027-03-07', 'A', 'B'))).toBe(8);
  });

  it('(j) kickoffIso: data+hora → ISO em -03:00; sem hora → null', () => {
    expect(kickoffIso('2027-01-13', '21:00')).toBe('2027-01-13T21:00:00-03:00');
    expect(kickoffIso('2027-01-13', null)).toBeNull();
  });

  it('(s) REGRESSÃO — snapshots reais: blocos detectados, nunca 0/0/0', () => {
    // Mês 11/2026: a página informa "197 partidas encontradas", mas
    // só renderiza a página 1 (21 blocos, 22–29/11 — ver "Página 1 de
    // 10" no HTML). Nenhum é Série A (fora de temporada), então todos
    // são ignorados — mas TÊM de ser detectados: o parser antigo
    // devolvia 0/0/0 aqui (auditoria da PR #32, B1).
    const nov = parseFerjMatchesPage(REAL_MES_2026_11_HTML(), { year: 2026, month: 11 });
    expect(nov.matches).toEqual([]);
    expect(nov.skippedBlocks).toBe(0);
    expect(nov.ignoredOtherCompetitions).toBe(21);
    // Mês 12/2026: 1 agendado (base SUB-16) — ignorado, não perdido.
    const dec = parseFerjMatchesPage(REAL_MES_2026_12_HTML(), { year: 2026, month: 12 });
    expect(dec.matches).toEqual([]);
    expect(dec.skippedBlocks).toBe(0);
    expect(dec.ignoredOtherCompetitions).toBe(1);
    // Dia 05/12/2026: 1 encerrado (B1) — ignorado, não perdido.
    const day = parseFerjMatchesPage(REAL_DIA_2026_12_05_HTML(), { year: 2026, month: 12 });
    expect(day.matches).toEqual([]);
    expect(day.skippedBlocks).toBe(0);
    expect(day.ignoredOtherCompetitions).toBe(1);
  });

  it('(t) REGRESSÃO — snapshots reais com override: extrai jogos reais', () => {
    // Brasileiro: 6 blocos; o primeiro é Atlético 0x2 Vasco.
    const br = parseFerjMatchesPage(REAL_MES_2026_11_HTML(), {
      year: 2026, month: 11, competition: 'BRASILEIRO · PROFISSIONAL · A',
    });
    expect(br.matches.length).toBe(6);
    expect(br.skippedBlocks).toBe(0);
    expect(br.ignoredOtherCompetitions).toBe(15);
    expect(br.matches[0]).toMatchObject({
      date: '2026-11-29', time: '19:30', status: 'finished',
      competition: 'BRASILEIRO · PROFISSIONAL · A',
      homeTeam: 'Atlético Mineiro (MG)', awayTeam: 'Vasco da Gama S.A.F',
      homeScore: 0, awayScore: 2, venue: 'ARENA MRV',
    });
    // Pênaltis: "2x a 2PÊN. (4) x (5)" vale o tempo normal (2x2).
    const sub20c = parseFerjMatchesPage(REAL_MES_2026_11_HTML(), {
      year: 2026, month: 11, competition: 'ESTADUAL · SUB-20 · C',
    });
    expect(sub20c.matches.length).toBe(2);
    expect(sub20c.matches[0]).toMatchObject({
      date: '2026-11-29', homeTeam: 'Barra Mansa F.C', awayTeam: 'S. E. de Búzios',
      homeScore: 2, awayScore: 2, venue: 'JOAQUIN A FLORES',
    });
    // B1, dia 05/12: Serrano 1x0 Niteroiense, com estádio.
    const b1 = parseFerjMatchesPage(REAL_DIA_2026_12_05_HTML(), {
      year: 2026, month: 12, competition: 'ESTADUAL · PROFISSIONAL · B1',
    });
    expect(b1.matches.length).toBe(1);
    expect(b1.matches[0]).toMatchObject({
      date: '2026-12-05', time: '15:00', status: 'finished',
      homeTeam: 'Serrano F.C', awayTeam: 'Niteroiense Futebol Clube',
      homeScore: 1, awayScore: 0, venue: 'ESTÁDIO ATÍLIO MAROTTI',
    });
    // Agendado de dezembro: "xSem placar" consumido — o visitante é
    // o Vasco, não a linha do placar; placar null; estádio lido.
    const ge = parseFerjMatchesPage(REAL_MES_2026_12_HTML(), {
      year: 2026, month: 12, competition: 'GUILHERME EMBRY · SUB-16 · BASE',
    });
    expect(ge.matches.length).toBe(1);
    expect(ge.matches[0]).toMatchObject({
      date: '2026-12-10', time: '10:00', status: 'scheduled',
      homeTeam: 'C.R Flamengo', awayTeam: 'Vasco da Gama S.A.F',
      homeScore: null, awayScore: null, venue: 'JOSÉ BASTOS PADILHA',
    });
    // Estádio em título, não maiúsculas ("Rei Pelé Rio de Janeiro").
    const copa = parseFerjMatchesPage(REAL_MES_2026_11_HTML(), {
      year: 2026, month: 11, competition: 'COPA RIO · BASE 11-12-13-14 · COPA',
    });
    const sub12 = copa.matches.find(
      (m) => m.homeTeam.includes('Sub 12') && m.awayTeam.includes('Sub 12'),
    );
    expect(sub12).toMatchObject({
      date: '2026-11-29', homeScore: 2, awayScore: 1,
      venue: 'Rei Pelé Rio de Janeiro',
    });
  });

  it('(u) "xSem placar" nunca vira visitante; pênaltis valem o tempo normal', () => {
    const scheduledHtml = `<html><body><h3>QUARTA-FEIRA, 13 DE JANEIRO</h3><div>
      <div>21:00</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Vasco da Gama S.A.F</div>
      <div>xSem placar</div>
      <div>Madureira Esporte Clube</div>
      <div>SÃO JANUÁRIO</div></div></body></html>`;
    const scheduled = parseFerjMatchesPage(scheduledHtml, { year: 2027, month: 1 });
    expect(scheduled.matches.length).toBe(1);
    expect(scheduled.matches[0]).toMatchObject({
      homeTeam: 'Vasco da Gama S.A.F', awayTeam: 'Madureira Esporte Clube',
      homeScore: null, awayScore: null, venue: 'SÃO JANUÁRIO',
    });
    expect(scheduled.skippedBlocks).toBe(0);

    const penaltiesHtml = `<html><body><h3>DOMINGO, 17 DE JANEIRO</h3><div>
      <div>16:00ENCERRADO</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Boavista Sport Club</div>
      <div>2x a 2PÊN. (4) x (5)</div>
      <div>Vasco da Gama S.A.F</div>
      <div>ESTÁDIO ELCYR RESENDE</div></div></body></html>`;
    const penalties = parseFerjMatchesPage(penaltiesHtml, { year: 2027, month: 1 });
    expect(penalties.matches.length).toBe(1);
    expect(penalties.matches[0]).toMatchObject({
      status: 'finished', homeScore: 2, awayScore: 2,
    });
    expect(penalties.skippedBlocks).toBe(0);
  });
});

describe('bolão B2.1 — cliente FERJ (sem rede)', () => {
  it('(i) busca a visão do mês com o User-Agent do projeto e conta 1 requisição', async () => {
    resetFerjUsageForTests();
    const seen: Array<{ url: string; headers: Record<string, string> | undefined }> = [];
    const fetchStub: FerjFetchFn = async (url, init) => {
      seen.push({ url, headers: init?.headers });
      return { ok: true, status: 200, text: async () => JAN_2027_HTML() };
    };
    const client = createFerjClient({ fetchFn: fetchStub });
    const page = await client.fetchMonth(2027, 1);
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe(
      'https://www.fferj.com.br/partidas?visao=mes&mes=1&ano=2027&genero=MASCULINO',
    );
    expect(seen[0].headers?.['User-Agent']).toMatch(/Vasco365Bot/);
    expect(page.matches.length).toBe(5);
    expect(page.requestsUsed).toBe(1);
    expect(getFerjUsage().requests).toBe(1);
    resetFerjUsageForTests();
  });

  it('(i) 403 vira FerjError de bloqueio; falha de rede vira FerjError status 0', async () => {
    const blocked: FerjFetchFn = async () => ({ ok: false, status: 403, text: async () => '' });
    const clientBlocked = createFerjClient({ fetchFn: blocked });
    await expect(clientBlocked.fetchMonth(2027, 1)).rejects.toMatchObject({
      status: 403,
    } satisfies Partial<FerjError>);
    await expect(clientBlocked.fetchMonth(2027, 1)).rejects.toThrow(/bloqueou|limitou/);

    const down: FerjFetchFn = async () => {
      throw new Error('ECONNREFUSED');
    };
    const clientDown = createFerjClient({ fetchFn: down });
    await expect(clientDown.fetchMonth(2027, 1)).rejects.toBeInstanceOf(FerjError);
    await expect(clientDown.fetchMonth(2027, 1)).rejects.toMatchObject({ status: 0 });
  });

  it('(i) mês inválido é recusado antes de qualquer fetch', async () => {
    let calls = 0;
    const fetchStub: FerjFetchFn = async () => {
      calls += 1;
      return { ok: true, status: 200, text: async () => '' };
    };
    const client = createFerjClient({ fetchFn: fetchStub });
    await expect(client.fetchMonth(2027, 13)).rejects.toBeInstanceOf(FerjError);
    expect(calls).toBe(0);
  });

  it('(x) fetchDay: URL da visão por dia + dia inválido recusado antes do fetch', async () => {
    resetFerjUsageForTests();
    const seen: string[] = [];
    const fetchStub: FerjFetchFn = async (url) => {
      seen.push(url);
      return { ok: true, status: 200, text: async () => DAY_2026_12_10_HTML() };
    };
    const client = createFerjClient({ fetchFn: fetchStub });
    const page = await client.fetchDay(2026, 12, 10);
    expect(seen).toEqual([
      'https://www.fferj.com.br/partidas?visao=dia&dia=10&mes=12&ano=2026&genero=MASCULINO',
    ]);
    // Dia 10/12/2026 real: 1 agendado (base SUB-16) — ignorado, não perdido.
    expect(page.matches).toEqual([]);
    expect(page.skippedBlocks).toBe(0);
    expect(page.ignoredOtherCompetitions).toBe(1);
    expect(page.requestsUsed).toBe(1);
    expect(getFerjUsage().requests).toBe(1);
    // Dia inválido (30/02) e mês inválido: recusados sem fetch.
    await expect(client.fetchDay(2027, 2, 30)).rejects.toBeInstanceOf(FerjError);
    await expect(client.fetchDay(2027, 13, 1)).rejects.toBeInstanceOf(FerjError);
    expect(seen.length).toBe(1);
    resetFerjUsageForTests();
  });
});

// ---------------------------------------------------------------------------
// Testes de integração (Postgres real + HTTP)
// ---------------------------------------------------------------------------

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-ferj.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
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

const EDITION_NAME = 'BOLAO-FERJ-TESTE Carioca';
const EDITION_SEASON = '2099';
const SEED_EDITION_NAME = 'Campeonato Carioca';
const SEED_EDITION_SEASON = '2027';

function expectSyncOk(summary: { ok: boolean; error?: string }): void {
  if (!summary.ok) throw new Error(`sync falhou: ${summary.error ?? 'sem erro registrado'}`);
  expect(summary.ok).toBe(true);
}

describe.skipIf(!dbAvailable)('bolão B2.1 — migration + sync + HTTP (Postgres real)', () => {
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
    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE name LIKE $1', ['BOLAO-FERJ-TESTE%']);
    await queryWithDeadlockRetry(pool,
      'DELETE FROM bolao_editions WHERE name = $1 AND season = $2',
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    setBolaoFerjSyncClient(null);
    await pool.end();
  });

  it('(k) migration 014 aplica 2x: kickoff_at anulável + colunas + índice UNIQUE', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '014_bolao_ferj.sql'),
      'utf8',
    );
    await applySqlWithRetry(pool, sql);
    await applySqlWithRetry(pool, sql);
    const nullable = await queryWithDeadlockRetry<{ is_nullable: string }>(pool,
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'bolao_matches' AND column_name = 'kickoff_at'`,
    );
    expect(nullable.rows[0].is_nullable).toBe('YES');
    const cols = await queryWithDeadlockRetry<{ column_name: string }>(pool,
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'bolao_matches'
          AND column_name IN ('kickoff_date', 'ferj_key', 'venue')
        ORDER BY column_name`,
    );
    expect(cols.rows).toEqual([
      { column_name: 'ferj_key' },
      { column_name: 'kickoff_date' },
      { column_name: 'venue' },
    ]);
    const idx = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM pg_indexes
        WHERE tablename = 'bolao_matches'
          AND indexname = 'idx_bolao_matches_edition_ferj_key'`,
    );
    expect(Number(idx.rows[0].n)).toBe(1);
    // A chave UNIQUE recusa duplicata na mesma edição.
    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-FERJ-TESTE Unica', '2099', 'draft') RETURNING id`,
      [],
    );
    const editionId = edition.rows[0].id;
    await queryWithDeadlockRetry(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_date, ferj_key)
       VALUES ($1, 1, 'Vasco da Gama', 'Madureira', '2027-01-13', '2027-01-13|vasco da gama|madureira')`,
      [editionId],
    );
    await expect(
      queryWithDeadlockRetry(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_date, ferj_key)
         VALUES ($1, 1, 'Vasco da Gama', 'Madureira', '2027-01-13', '2027-01-13|vasco da gama|madureira')`,
        [editionId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('(l) semente cria os 6 jogos do Vasco — sem hora, com data da rodada', async () => {
    const fake = new FakeFerjClient();
    const summary = await syncBolaoFerj(pool, {
      client: fake,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2026-12-10',
    });
    expectSyncOk(summary);
    expect(summary.source).toBe('ferj');
    expect(summary.fixtures_fetched).toBe(0);
    expect(summary.matches_upserted).toBe(6);
    expect(summary.results_recorded).toBe(0);
    expect(summary.requests_used).toBe(1);
    expect(summary.requests_remaining).toBeNull();

    const matches = await queryWithDeadlockRetry<{
      round: number;
      home_team: string;
      away_team: string;
      kickoff_at: string | Date | null;
      // O pg devolve DATE como Date em runtime.
      kickoff_date: string | Date;
      venue: string | null;
      ferj_key: string;
      status: string;
    }>(pool,
      `SELECT round, home_team, away_team, kickoff_at, kickoff_date, venue, ferj_key, m.status
         FROM bolao_matches m JOIN bolao_editions e ON e.id = m.edition_id
        WHERE e.name = $1 AND e.season = $2 ORDER BY kickoff_date`,
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    expect(matches.rows.length).toBe(6);
    expect(matches.rows.map((r) => r.round)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(matches.rows.every((r) => r.kickoff_at === null)).toBe(true);
    expect(
      matches.rows.map((r) =>
        r.kickoff_date instanceof Date
          ? r.kickoff_date.toISOString().slice(0, 10)
          : r.kickoff_date,
      ),
    ).toEqual([
      '2027-01-13', '2027-01-17', '2027-01-20', '2027-01-24', '2027-01-31', '2027-02-06',
    ]);
    expect(matches.rows[0].venue).toBe('São Januário');
    expect(matches.rows[3].venue).toBe('Maracanã');
    expect(matches.rows[1].venue).toBeNull();
    expect(matches.rows[0].ferj_key).toBe('2027-01-13|vasco da gama|madureira');
    expect(matches.rows.every((r) => r.status === 'scheduled')).toBe(true);
    expect(FERJ_SEED_FIXTURES_2027.length).toBe(6);
  });

  it('(m) sync idempotente: 2ª rodada não duplica a semente', async () => {
    const fake = new FakeFerjClient();
    await syncBolaoFerj(pool, {
      client: fake,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2026-12-10',
    });
    const second = await syncBolaoFerj(pool, {
      client: fake,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2026-12-10',
    });
    expectSyncOk(second);
    // F5: a 2ª rodada não muda nada na semente (já existe, rodada e
    // estádio iguais) — re-toque sem mudança NÃO conta como upsert.
    expect(second.matches_upserted).toBe(0);
    const counts = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE e.name = $1 AND e.season = $2`,
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    expect(Number(counts.rows[0].n)).toBe(6);
  });

  it('(n) página de janeiro: preenche horas, registra resultado e cancela o adiado', async () => {
    const fake = new FakeFerjClient({ pages: { '2027-1': JAN_2027_HTML() } });
    const summary = await syncBolaoFerj(pool, {
      client: fake,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2027-01-12',
    });
    expectSyncOk(summary);
    expect(summary.fixtures_fetched).toBe(5);
    // 0 da semente (re-toque não conta — F5) + 5 da página (os 4 do
    // Vasco atualizam a semente; Botafogo x Nova Iguaçu é novo).
    expect(summary.matches_upserted).toBe(5);
    expect(summary.results_recorded).toBe(1);
    // 1 mês + 7 dias (backfill F7 — hoje 12/01, em temporada).
    expect(summary.requests_used).toBe(8);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      'SELECT id FROM bolao_editions WHERE name = $1 AND season = $2',
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    const editionId = edition.rows[0].id;
    const matches = await queryWithDeadlockRetry<{
      home_team: string;
      away_team: string;
      status: string;
      home_score: number | null;
      away_score: number | null;
      result_source: string | null;
      kickoff_at: string | null;
      kickoff_date: string;
      round: number;
    }>(pool,
      `SELECT home_team, away_team, status, home_score, away_score,
              result_source, kickoff_at, kickoff_date, round
         FROM bolao_matches WHERE edition_id = $1 ORDER BY kickoff_date, home_team`,
      [editionId],
    );
    expect(matches.rows.length).toBe(7);
    const vascoMad = matches.rows.find(
      (r) => r.home_team.includes('Vasco') && r.away_team.includes('Madureira'),
    );
    expect(vascoMad?.status).toBe('scheduled');
    // Hora preenchida pela FERJ (a semente não tinha hora): 21:00 em
    // BRT (America/Sao_Paulo) = 2027-01-14T00:00:00Z; o pg devolve
    // timestamptz como Date, então compara o ISO UTC.
    expect(vascoMad?.kickoff_at).toBeTruthy();
    expect(new Date(vascoMad?.kickoff_at as string | Date).toISOString()).toBe(
      '2027-01-14T00:00:00.000Z',
    );
    const boavistaVasco = matches.rows.find((r) => r.home_team.includes('Boavista'));
    expect(boavistaVasco?.status).toBe('finished');
    expect(boavistaVasco?.home_score).toBe(1);
    expect(boavistaVasco?.away_score).toBe(2);
    expect(boavistaVasco?.result_source).toBe('ferj');
    const fluVasco = matches.rows.find((r) => r.home_team.includes('Fluminense'));
    expect(fluVasco?.status).toBe('cancelled');
    const botaNova = matches.rows.find((r) => r.home_team.includes('Botafogo'));
    expect(botaNova?.status).toBe('scheduled');
    expect(botaNova?.round).toBe(1);
  });

  it('(o) reconciliação de data: jogo 1 dia depois corrige a linha, sem duplicar', async () => {
    const empty = new FakeFerjClient();
    await syncBolaoFerj(pool, {
      client: empty,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2026-12-10',
    });
    const movedHtml = `<html><body><h3>QUINTA-FEIRA, 14 DE JANEIRO</h3><div>
      <div>20:00</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Vasco da Gama S.A.F</div>
      <div>Madureira Esporte Clube</div>
      <div>SÃO JANUÁRIO</div></div></body></html>`;
    const moved = new FakeFerjClient({ pages: { '2027-1': movedHtml } });
    const summary = await syncBolaoFerj(pool, {
      client: moved,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2027-01-12',
    });
    expectSyncOk(summary);
    const rows = await queryWithDeadlockRetry<{
      kickoff_date: string | Date;
      kickoff_at: string | Date | null;
      ferj_key: string;
    }>(pool,
      `SELECT m.kickoff_date, m.kickoff_at, m.ferj_key FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE e.name = $1 AND e.season = $2
         AND m.home_team ILIKE '%Vasco%' AND m.away_team ILIKE '%Madureira%'`,
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    expect(rows.rows.length).toBe(1);
    const rowDate =
      rows.rows[0].kickoff_date instanceof Date
        ? rows.rows[0].kickoff_date.toISOString().slice(0, 10)
        : rows.rows[0].kickoff_date;
    expect(rowDate).toBe('2027-01-14');
    // 20:00 em BRT = 2027-01-14T23:00:00Z (pg devolve Date).
    expect(new Date(rows.rows[0].kickoff_at as string | Date).toISOString()).toBe(
      '2027-01-14T23:00:00.000Z',
    );
    expect(rows.rows[0].ferj_key).toBe('2027-01-14|vasco da gama|madureira');
  });

  it('(p) semente NÃO dispara para outra edição; página vazia completa ok', async () => {
    const fake = new FakeFerjClient();
    const summary = await syncBolaoFerj(pool, {
      client: fake,
      editionName: EDITION_NAME,
      seasonLabel: EDITION_SEASON,
      today: '2026-12-10',
    });
    expectSyncOk(summary);
    expect(summary.fixtures_fetched).toBe(0);
    expect(summary.matches_upserted).toBe(0);
    expect(summary.results_recorded).toBe(0);
    const counts = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE e.name = $1 AND e.season = $2`,
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(Number(counts.rows[0].n)).toBe(0);
  });

  it('(q) layout mudou: blocos com cara de jogo e nenhum válido → erro claro, nada escrito', async () => {
    const garbageHtml = `<html><body><h3>SÁBADO, 5 DE DEZEMBRO</h3>
      <div>18:00</div><div>lixo sem competição</div>
      <div>19:00</div><div>outro lixo</div></body></html>`;
    const garbage = new FakeFerjClient({ pages: { '2026-12': garbageHtml } });
    const summary = await syncBolaoFerj(pool, {
      client: garbage,
      editionName: EDITION_NAME,
      seasonLabel: EDITION_SEASON,
      today: '2026-12-10',
    });
    expect(summary.ok).toBe(false);
    expect(summary.error).toMatch(/layout/);
    expect(summary.skipped_blocks).toBe(2);
    const counts = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE e.name = $1 AND e.season = $2`,
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(Number(counts.rows[0].n)).toBe(0);
  });

  it('(v) 0 blocos em temporada falha alto; fora dela completa ok', async () => {
    // Em temporada (jan–mar), uma página que responde 200 e não rende
    // NENHUM bloco (0 válidos, 0 ignorados, 0 pulados) é layout
    // quebrado — a rodada falha em vez de fingir mês vazio (F1;
    // regressão da falha silenciosa da auditoria da PR #32).
    const empty = new FakeFerjClient();
    const inSeason = await syncBolaoFerj(pool, {
      client: empty,
      editionName: EDITION_NAME,
      seasonLabel: EDITION_SEASON,
      today: '2027-01-15',
    });
    expect(inSeason.ok).toBe(false);
    expect(inSeason.error).toMatch(/temporada|layout/i);
    expect(inSeason.fixtures_fetched).toBe(0);
    const counts = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM bolao_matches m
        JOIN bolao_editions e ON e.id = m.edition_id
       WHERE e.name = $1 AND e.season = $2`,
      [EDITION_NAME, EDITION_SEASON],
    );
    expect(Number(counts.rows[0].n)).toBe(0);

    // Mas blocos detectados e só-ignorados (outra competição) em
    // temporada NÃO falham — a página tinha jogos, só nenhum Série A.
    const onlyIgnored = new FakeFerjClient({ pages: { '2027-1': DAY_2026_12_05_HTML() } });
    const ignoredOk = await syncBolaoFerj(pool, {
      client: onlyIgnored,
      editionName: EDITION_NAME,
      seasonLabel: EDITION_SEASON,
      today: '2027-01-15',
    });
    expectSyncOk(ignoredOk);
    expect(ignoredOk.fixtures_fetched).toBe(0);
    expect(ignoredOk.ignored_other_competitions).toBe(1);

    // Fora da temporada, página vazia de verdade completa ok (já
    // pinado em (p); aqui só o contraste explícito com janeiro).
    const outOfSeason = await syncBolaoFerj(pool, {
      client: empty,
      editionName: EDITION_NAME,
      seasonLabel: EDITION_SEASON,
      today: '2026-12-10',
    });
    expectSyncOk(outOfSeason);
  });

  it('(w) F7 — backfill por dia: resultado fora da página 1 do mês é recuperado', async () => {
    // Hoje 20/01/2027: a visão do mês (página 1) só traz o jogo de
    // hoje (Vasco x Botafogo, agendado) — o resultado de 13/01
    // (Vasco 2x1 Madureira) já caiu da página 1. Sem o backfill por
    // dia, esse resultado seria perdido; com ele, a visão do dia
    // 13/01 o recupera (o teste (o) tinha movido esse jogo para
    // 14/01 — a reconciliação ±2 dias acerta a linha de volta).
    const monthHtml = `<html><body><h3>QUARTA-FEIRA, 20 DE JANEIRO</h3><div>
      <div>21:30</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Vasco da Gama S.A.F</div>
      <div>xSem placar</div>
      <div>Botafogo F.R</div>
      <div>SÃO JANUÁRIO</div></div></body></html>`;
    const day13Html = `<html><body><h3>QUARTA-FEIRA, 13 DE JANEIRO</h3><div>
      <div>21:00ENCERRADO</div>
      <div>ESTADUAL · PROFISSIONAL · SÉRIE A</div>
      <div>Vasco da Gama S.A.F</div>
      <div>2x a 1</div>
      <div>Madureira Esporte Clube</div>
      <div>SÃO JANUÁRIO</div></div></body></html>`;
    const fake = new FakeFerjClient({
      pages: { '2027-1': monthHtml },
      dayPages: { '2027-1-13': day13Html },
    });
    const summary = await syncBolaoFerj(pool, {
      client: fake,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2027-01-20',
    });
    expectSyncOk(summary);
    // 1 do mês + 1 do dia 13 (deduplicados pela chave).
    expect(summary.fixtures_fetched).toBe(2);
    // 0 da semente (re-toque não conta — F5) + 2 da página.
    expect(summary.matches_upserted).toBe(2);
    expect(summary.results_recorded).toBe(1);
    // 1 mês + 7 dias (13–19/01).
    expect(summary.requests_used).toBe(8);
    expect(fake.dayCalls.map((c) => c.day)).toEqual([13, 14, 15, 16, 17, 18, 19]);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      'SELECT id FROM bolao_editions WHERE name = $1 AND season = $2',
      [SEED_EDITION_NAME, SEED_EDITION_SEASON],
    );
    const vascoMad = await queryWithDeadlockRetry<{
      status: string;
      home_score: number | null;
      away_score: number | null;
      result_source: string | null;
      kickoff_date: string | Date;
    }>(pool,
      `SELECT status, home_score, away_score, result_source, kickoff_date
         FROM bolao_matches WHERE edition_id = $1
           AND home_team ILIKE '%Vasco%' AND away_team ILIKE '%Madureira%'`,
      [edition.rows[0].id],
    );
    expect(vascoMad.rows.length).toBe(1);
    const rowDate =
      vascoMad.rows[0].kickoff_date instanceof Date
        ? vascoMad.rows[0].kickoff_date.toISOString().slice(0, 10)
        : vascoMad.rows[0].kickoff_date;
    expect(rowDate).toBe('2027-01-13');
    expect(vascoMad.rows[0]).toMatchObject({
      status: 'finished', home_score: 2, away_score: 1, result_source: 'ferj',
    });

    // Falha num dia isolado NÃO derruba a rodada: o dia 15/01 falha,
    // o mês e os outros dias seguem — e o resultado de 13/01, já
    // registrado, não re-registra sem force.
    const failing = new FakeFerjClient({
      pages: { '2027-1': monthHtml },
      dayPages: { '2027-1-13': day13Html },
      dayFails: { '2027-1-15': 'FERJ respondeu HTTP 500 em /partidas' },
    });
    const second = await syncBolaoFerj(pool, {
      client: failing,
      editionName: SEED_EDITION_NAME,
      seasonLabel: SEED_EDITION_SEASON,
      today: '2027-01-20',
    });
    expectSyncOk(second);
    expect(second.fixtures_fetched).toBe(2);
    expect(second.results_recorded).toBe(0);
    expect(failing.dayCalls.length).toBe(7);
  });

  it('(r) HTTP: 503/401/202/409 + status com resumo FERJ e ferj_usage_today', async () => {
    const tokenHeaders = { authorization: 'Bearer token-falso-teste-ferj' };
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

    // Edição própria do teste HTTP.
    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-FERJ-TESTE HTTP', '2099', 'draft') RETURNING id`,
      [],
    );
    const editionId = edition.rows[0].id;

    // 409: segunda chamada enquanto a rodada está em curso (fake com
    // trava em fetchMonth, liberada depois do 409).
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const slowFake = new FakeFerjClient({
      // A página servida é a de janeiro (conteúdo fixo do fake); a
      // rodada pede dezembro/2026 (hoje real), então a chave é 2026-12.
      pages: { '2026-12': JAN_2027_HTML() },
      fetchGate: gate,
    });
    setBolaoFerjSyncClient(slowFake);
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
    let ferjUsage: Record<string, unknown> | null = null;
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
        ferj_usage_today: Record<string, unknown>;
      };
      if (!body.running && body.last_run) {
        lastRun = body.last_run;
        ferjUsage = body.ferj_usage_today;
        expect(body.sync_status.matches_total).toBe(5);
        expect(body.sync_status.matches_finished).toBe(1);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(lastRun).toBeTruthy();
    expect(lastRun?.ok).toBe(true);
    expect(lastRun?.source).toBe('ferj');
    expect(lastRun?.results_recorded).toBe(1);
    expect(lastRun?.matches_upserted).toBe(5);
    // ferj_usage_today é o contador do cliente REAL (o fake não o
    // alimenta): só o formato é pinado aqui, não a contagem.
    expect(ferjUsage).toMatchObject({ date: expect.any(String) });
    expect(typeof ferjUsage?.requests).toBe('number');
    setBolaoFerjSyncClient(null);
  });
});
