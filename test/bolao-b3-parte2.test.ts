// bolao-b3-parte2.test.ts — jogos + edições + alias de palpites do
// Bolão (etapa B3, back, parte 2; sem migration nova — o schema da
// B0 já cobre bolao_editions/bolao_matches/bolao_predictions, e a
// edição vigente é DERIVADA do status, não é coluna).
// Teste de integração REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b3.test.ts). Se o banco não estiver
// acessível, o bloco é pulado com aviso.
//
// O que é pinado aqui:
//   (a) GET /bolao/editions lista as edições, com a vigente marcada
//       (is_current): 'open' vence 'draft' mais recente;
//   (b) GET /bolao/matches sem edition_id usa a edição vigente e
//       não traz jogos de outra edição;
//   (c) GET /bolao/matches com edition_id usa a edição pedida;
//   (d) cada jogo carrega SÓ o palpite do próprio usuário (ou
//       null) — nunca o de terceiros;
//   (e) jogo finalizado traz o placar; jogo sem hora traz
//       kickoff_at null + kickoff_date;
//   (f) sem token / com token inválido → 401 (matches e editions);
//   (g) edition_id malformado → 400; edição inexistente → 404;
//   (h) GET /bolao/me/predictions é alias de GET /bolao/predictions
//       (mesmo corpo); os aliases /api/ funcionam;
//   (i) sem edição 'open', a vigente é a 'draft' mais recente
//       (fallback) — ÚLTIMO teste do arquivo: ele apaga a edição
//       'open' (a cascata apaga os jogos/palpites dela).
//
// Auth stubada: o verificador real (GET ${SUPABASE_URL}/auth/v1/user)
// é substituído por setAuthVerifier — nenhum teste aqui faz rede.
// SUPABASE_URL/ANON_KEY recebem valores falsos só para o 503 não
// disparar (o verificador é stubado; nada sai à rede).
//
// Determinismo sob execução paralela: nenhum outro arquivo de
// teste cria edição 'open' (todos usam 'draft' — verificado por
// grep), então a edição 'open' deste arquivo é a única 'open' do
// banco. As edições daqui têm created_at explícito em 2098 (mais
// recente que qualquer edição criada "agora" pelos outros arquivos),
// então o fallback (i) também é determinístico.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { randomUUID } from 'node:crypto';
import { setAuthVerifier } from '../src/bolao/auth.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

// Valores FALSOS, só para o servidor considerar a auth configurada
// (o verificador é stubado; nada sai à rede).
process.env.SUPABASE_URL = 'https://bolao-b3p2-teste.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-key-falsa-de-teste';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b3-parte2.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão de bolao-b3.test.ts: aplica 001–014 (idempotentes),
  // com retry nas corridas conhecidas de DDL entre arquivos de teste.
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

// Subs (ids) dos usuários de teste — um UUID fixo por usuário, para
// o stub mapear token → { id, email } como o Supabase faria.
const USER_A = randomUUID(); // Zeca
const USER_B = randomUUID(); // Beto

const TOKENS: Record<string, { id: string; email: string | null }> = {
  'token-usuario-a': { id: USER_A, email: 'bolao-b3p2-zeca@exemplo.local' },
  'token-usuario-b': { id: USER_B, email: 'bolao-b3p2-beto@exemplo.local' },
};

async function tokenStub(token: string) {
  return TOKENS[token] ?? null;
}

const EDITION_OPEN_NAME = 'BOLAO-B3P2-TESTE Carioca';
const EDITION_DRAFT_NAME = 'BOLAO-B3P2-TESTE Outra';
const EDITION_SEASON = '2098';

describe.skipIf(!dbAvailable)('bolão B3 parte 2 — jogos, edições e alias (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  let editionOpenId = '';
  let editionDraftId = '';
  // m1/m2 agendados (edição open); m3 finalizado com placar;
  // m4 sem hora (kickoff NULL + kickoff_date); m5 edição draft.
  const matchIds: Record<string, string> = {};

  function authHeaders(token: string) {
    return { authorization: `Bearer ${token}` };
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

  async function insertMatch(
    edition: string,
    round: number,
    homeTeam: string,
    awayTeam: string,
    kickoffAt: string | null,
    extra: string = '',
    extraParams: unknown[] = [],
  ): Promise<string> {
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at ${extra})
       VALUES ($1, $2, $3, $4, $5 ${extraParams.map((_, i) => `, $${6 + i}`).join('')}) RETURNING id`,
      [edition, round, homeTeam, awayTeam, kickoffAt, ...extraParams],
    );
    return rows[0].id;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);
    setAuthVerifier(tokenStub);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    // Limpeza de resto de rodada anterior interrompida (a cascata
    // apaga jogos/palpites; os usuários de teste vão à parte).
    await queryWithDeadlockRetry(pool,
      'DELETE FROM bolao_editions WHERE (name, season) IN (($1, $2), ($3, $2))',
      [EDITION_OPEN_NAME, EDITION_SEASON, EDITION_DRAFT_NAME],
    );
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B],
    ]);
    // Resto de rodada interrompida: mesmo e-mail, outro id — sem isto
    // o createProfile bate no UNIQUE de users.email (409).
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email = ANY($1::text[])', [
      ['bolao-b3p2-zeca@exemplo.local', 'bolao-b3p2-beto@exemplo.local'],
    ]);

    // created_at explícito em 2098 (mais recente que as edições
    // "agora" dos outros arquivos): a 'open' é a única 'open' do
    // banco e a 'draft' é a 'draft' mais recente — determinístico
    // mesmo com os arquivos de teste rodando em paralelo.
    const open = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status, created_at)
       VALUES ($1, $2, 'open', '2098-01-01T00:00:00.000Z') RETURNING id`,
      [EDITION_OPEN_NAME, EDITION_SEASON],
    );
    editionOpenId = open.rows[0].id;
    const draft = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status, created_at)
       VALUES ($1, $2, 'draft', '2098-01-02T00:00:00.000Z') RETURNING id`,
      [EDITION_DRAFT_NAME, EDITION_SEASON],
    );
    editionDraftId = draft.rows[0].id;

    matchIds.m1 = await insertMatch(editionOpenId, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z');
    matchIds.m2 = await insertMatch(editionOpenId, 2, 'Vasco', 'Botafogo', '2099-01-20T19:00:00.000Z');
    matchIds.m3 = await insertMatch(
      editionOpenId, 3, 'Vasco', 'Flamengo', '2099-01-24T19:00:00.000Z',
      ', status, home_score, away_score', ['finished', 2, 1],
    );
    matchIds.m4 = await insertMatch(editionOpenId, 6, 'Vasco', 'Americano', null, ', kickoff_date', ['2099-02-06']);
    matchIds.m5 = await insertMatch(editionDraftId, 2, 'Vasco', 'Flamengo', '2099-01-20T19:00:00.000Z');

    await createProfile('token-usuario-a', 'Zeca', '(21) 99999-0010');
    await createProfile('token-usuario-b', 'Beto', '(21) 99999-0011');

    // Zeca palpita no m1 (2x1); Beto não palpita em nada.
    const pred = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
      payload: { match_id: matchIds.m1, home_score: 2, away_score: 1 },
    });
    expect(pred.statusCode).toBe(200);
  });

  afterAll(async () => {
    // O teste (i) já apagou a edição 'open'; os DELETEs aqui são
    // no-op para o que não existe mais.
    if (editionOpenId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionOpenId]);
    }
    if (editionDraftId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionDraftId]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B],
    ]);
    setAuthVerifier(null);
    await pool.end();
  });

  it('(a) GET /bolao/editions: lista as edições, vigente marcada (open vence draft mais recente)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/bolao/editions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(Array.isArray(body.editions)).toBe(true);
    const open = body.editions.find((e: Record<string, any>) => e.id === editionOpenId);
    const draft = body.editions.find((e: Record<string, any>) => e.id === editionDraftId);
    expect(open).toBeDefined();
    expect(open.name).toBe(EDITION_OPEN_NAME);
    expect(open.season).toBe(EDITION_SEASON);
    expect(open.status).toBe('open');
    expect(open.is_current).toBe(true);
    expect(draft).toBeDefined();
    expect(draft.status).toBe('draft');
    expect(draft.is_current).toBe(false);
    // Os que têm created_at mais recente vêm primeiro.
    expect(body.editions[0].id).toBe(editionDraftId);
    expect(body.editions[1].id).toBe(editionOpenId);
  });

  it('(b) GET /bolao/matches sem edition_id: usa a edição vigente, só os jogos dela, em ordem', async () => {
    const res = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: authHeaders('token-usuario-a'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.edition.id).toBe(editionOpenId);
    expect(body.edition.is_current).toBe(true);
    expect(body.matches.map((m: Record<string, any>) => m.id)).toEqual([
      matchIds.m1, matchIds.m2, matchIds.m3, matchIds.m4,
    ]);
    expect(body.matches.every((m: Record<string, any>) => m.edition_id === editionOpenId)).toBe(true);
  });

  it('(c) GET /bolao/matches com edition_id: usa a edição pedida (não vigente)', async () => {
    const res = await app.inject({
      method: 'GET', url: `/bolao/matches?edition_id=${editionDraftId}`,
      headers: authHeaders('token-usuario-a'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.edition.id).toBe(editionDraftId);
    expect(body.edition.is_current).toBe(false);
    expect(body.matches.map((m: Record<string, any>) => m.id)).toEqual([matchIds.m5]);
  });

  it('(d) cada jogo carrega SÓ o palpite do próprio usuário (ou null)', async () => {
    const mine = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: authHeaders('token-usuario-a'),
    });
    expect(mine.statusCode).toBe(200);
    const myBody = mine.json() as Record<string, any>;
    const m1 = myBody.matches.find((m: Record<string, any>) => m.id === matchIds.m1);
    const m2 = myBody.matches.find((m: Record<string, any>) => m.id === matchIds.m2);
    expect(m1.prediction).not.toBeNull();
    expect(m1.prediction.home_score).toBe(2);
    expect(m1.prediction.away_score).toBe(1);
    expect(m1.prediction.id).toBeTruthy();
    expect(m2.prediction).toBeNull();

    // Beto não palpitou: o palpite do Zeca NÃO aparece para ele.
    const other = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: authHeaders('token-usuario-b'),
    });
    expect(other.statusCode).toBe(200);
    const otherBody = other.json() as Record<string, any>;
    const m1Other = otherBody.matches.find((m: Record<string, any>) => m.id === matchIds.m1);
    expect(m1Other.prediction).toBeNull();
  });

  it('(e) jogo finalizado traz o placar; jogo sem hora traz kickoff_at null + kickoff_date', async () => {
    const res = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: authHeaders('token-usuario-a'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    const m3 = body.matches.find((m: Record<string, any>) => m.id === matchIds.m3);
    expect(m3.status).toBe('finished');
    expect(m3.home_score).toBe(2);
    expect(m3.away_score).toBe(1);
    const m4 = body.matches.find((m: Record<string, any>) => m.id === matchIds.m4);
    expect(m4.kickoff_at).toBeNull();
    expect(m4.kickoff_date).toBe('2099-02-06');
    expect(m4.venue).toBeNull();
  });

  it('(f) sem token / com token inválido → 401 (matches e editions)', async () => {
    const noTokenMatches = await app.inject({ method: 'GET', url: '/bolao/matches' });
    expect(noTokenMatches.statusCode).toBe(401);
    const noTokenEditions = await app.inject({ method: 'GET', url: '/bolao/editions' });
    expect(noTokenEditions.statusCode).toBe(401);
    const badToken = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: { authorization: 'Bearer token-invalido' },
    });
    expect(badToken.statusCode).toBe(401);
  });

  it('(g) edition_id malformado → 400; edição inexistente → 404', async () => {
    const bad = await app.inject({
      method: 'GET', url: '/bolao/matches?edition_id=nao-um-uuid',
      headers: authHeaders('token-usuario-a'),
    });
    expect(bad.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'GET', url: `/bolao/matches?edition_id=${randomUUID()}`,
      headers: authHeaders('token-usuario-a'),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('(h) GET /bolao/me/predictions é alias de GET /bolao/predictions; aliases /api/ funcionam', async () => {
    const canonical = await app.inject({
      method: 'GET', url: '/bolao/me/predictions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(canonical.statusCode).toBe(200);
    const legacy = await app.inject({
      method: 'GET', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(legacy.statusCode).toBe(200);
    // Mesmo corpo nas duas rotas (só o meu palpite no m1).
    expect(canonical.json()).toEqual(legacy.json());
    expect((canonical.json() as Record<string, any>).predictions.length).toBe(1);
    expect((canonical.json() as Record<string, any>).predictions[0].match_id).toBe(matchIds.m1);

    const apiAlias = await app.inject({
      method: 'GET', url: '/api/bolao/me/predictions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(apiAlias.statusCode).toBe(200);
    const apiMatches = await app.inject({
      method: 'GET', url: '/api/bolao/matches',
      headers: authHeaders('token-usuario-a'),
    });
    expect(apiMatches.statusCode).toBe(200);
    const apiEditions = await app.inject({
      method: 'GET', url: '/api/bolao/editions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(apiEditions.statusCode).toBe(200);
  });

  // ÚLTIMO teste do arquivo: apaga a edição 'open' (a cascata
  // apaga os jogos e os palpites dela) e pinna o fallback da
  // edição vigente para a 'draft' mais recente.
  it('(i) sem edição open, a vigente é a draft mais recente', async () => {
    await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionOpenId]);
    // A vigente é GLOBAL (não há filtro por arquivo): outros
    // arquivos de teste podem ter uma edição 'open' viva por alguns
    // segundos (B4 (j) e follow-up (e) abrem a sua para o CLI; a
    // B5 abre as suas para o gatilho) — todas são transitórias
    // (fechadas/apagadas no fim do teste ou do arquivo). Espera
    // até não haver nenhuma 'open' antes de afirmar, em vez de
    // depender da ordem de execução dos arquivos em paralelo.
    for (let attempt = 0; attempt < 120; attempt++) {
      const probe = await app.inject({
        method: 'GET', url: '/bolao/editions',
        headers: authHeaders('token-usuario-a'),
      });
      expect(probe.statusCode).toBe(200);
      const probeBody = probe.json() as Record<string, any>;
      const open = (probeBody.editions as Array<Record<string, any>>).filter(
        (e) => e.status === 'open',
      );
      if (open.length === 0) break;
      if (attempt === 119) {
        throw new Error(`ainda ha edicao open apos 30 s: ${JSON.stringify(open.map((e) => e.id))}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const editions = await app.inject({
      method: 'GET', url: '/bolao/editions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(editions.statusCode).toBe(200);
    const editionsBody = editions.json() as Record<string, any>;
    const draft = editionsBody.editions.find((e: Record<string, any>) => e.id === editionDraftId);
    expect(draft).toBeDefined();
    expect(draft.is_current).toBe(true);
    expect(editionsBody.editions.filter((e: Record<string, any>) => e.is_current).length).toBe(1);

    const matches = await app.inject({
      method: 'GET', url: '/bolao/matches',
      headers: authHeaders('token-usuario-a'),
    });
    expect(matches.statusCode).toBe(200);
    const matchesBody = matches.json() as Record<string, any>;
    expect(matchesBody.edition.id).toBe(editionDraftId);
    expect(matchesBody.matches.map((m: Record<string, any>) => m.id)).toEqual([matchIds.m5]);
  });
});
