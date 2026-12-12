// bolao-b3.test.ts — palpites do Bolão (etapa B3, back; sem migration
// nova — o schema da B0 já cobre bolao_predictions, e o kickoff_at
// anulável veio na migration 014).
// Teste de integração REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b1.test.ts). Se o banco não estiver acessível,
// o bloco é pulado com aviso.
//
// O que é pinado aqui:
//   (a) POST cria palpite (200, created true, placar + jogo embutido);
//   (b) POST upsert antes do apito (200, created false, placar
//       alterado, UMA só linha no banco);
//   (c) POST após o kickoff → 409 (criação e alteração; o placar
//       original fica intacto);
//   (d) POST em jogo finalizado, cancelado ou com resultado
//       registrado → 409;
//   (e) POST em jogo com kickoff_at NULL → 200 (decisão B3: sem hora
//       conhecida não há trava por horário — ver docs/DECISOES.md);
//   (f) POST placar inválido (negativo, decimal, string, ausente)
//       → 400;
//   (g) POST jogo inexistente (UUID válido) → 404; match_id
//       malformado → 400;
//   (h) POST sem token / com token inválido → 401;
//   (i) POST sem perfil completo → 409; após criar o perfil, 200;
//   (j) POST com scorer_player_id → 400 (sem autor do gol); null
//       explícito é aceito;
//   (k) GET lista SÓ os meus palpites, com filtros por match_id e
//       edition_id; sem token → 401; filtro malformado → 400;
//   (l) dois usuários podem palpitar o mesmo jogo (unique é por
//       usuário);
//   (m) 503 sem SUPABASE_URL configurado;
//   (n) o alias /api/bolao/predictions funciona.
//
// Auth stubada: o verificador real (GET ${SUPABASE_URL}/auth/v1/user)
// é substituído por setAuthVerifier — nenhum teste aqui faz rede.
// SUPABASE_URL/ANON_KEY recebem valores falsos só para o 503 não
// disparar fora do teste (m).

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
// fora do teste de 503 (o verificador é stubado; nada sai à rede).
process.env.SUPABASE_URL = 'https://bolao-b3-teste.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-key-falsa-de-teste';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b3.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão de bolao-b1.test.ts: aplica 001–014 (idempotentes),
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
const USER_C = randomUUID(); // Rui (sem perfil — teste i)

const TOKENS: Record<string, { id: string; email: string | null }> = {
  'token-usuario-a': { id: USER_A, email: 'bolao-b3-zeca@exemplo.local' },
  'token-usuario-b': { id: USER_B, email: 'bolao-b3-beto@exemplo.local' },
  'token-usuario-c': { id: USER_C, email: 'bolao-b3-rui@exemplo.local' },
};

async function tokenStub(token: string) {
  return TOKENS[token] ?? null;
}

const EDITION_NAME = 'BOLAO-B3-TESTE Carioca';
const EDITION_SEASON = '2099';
const EDITION2_NAME = 'BOLAO-B3-TESTE Outra';

describe.skipIf(!dbAvailable)('bolão B3 — palpites (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  let editionId = '';
  let edition2Id = '';
  // m1 futuro/agendado; m2 futuro/agendado; m3 apito passado;
  // m4 finalizado; m5 cancelado; m6 kickoff NULL; m7 agendado COM
  // resultado; m8 futuro (vira passado no teste c); m9 edição 2.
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

  async function postPrediction(
    token: string,
    payload: Record<string, unknown>,
    url = '/bolao/predictions',
  ) {
    return app.inject({
      method: 'POST', url,
      headers: authHeaders(token),
      payload,
    });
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
      [EDITION_NAME, EDITION_SEASON, EDITION2_NAME],
    );
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B, USER_C],
    ]);
    // Resto de rodada interrompida: mesmo e-mail, outro id (randomUUID
    // novo a cada rodada) — sem isto o createProfile bate no UNIQUE
    // de users.email e responde 409.
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email = ANY($1::text[])', [
      ['bolao-b3-zeca@exemplo.local', 'bolao-b3-beto@exemplo.local', 'bolao-b3-rui@exemplo.local'],
    ]);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;
    const edition2 = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION2_NAME, EDITION_SEASON],
    );
    edition2Id = edition2.rows[0].id;

    matchIds.m1 = await insertMatch(editionId, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z');
    matchIds.m2 = await insertMatch(editionId, 2, 'Vasco', 'Botafogo', '2099-01-20T19:00:00.000Z');
    matchIds.m3 = await insertMatch(editionId, 3, 'Vasco', 'Fluminense', '2020-01-13T19:00:00.000Z');
    matchIds.m4 = await insertMatch(
      editionId, 4, 'Vasco', 'Flamengo', '2099-01-24T19:00:00.000Z',
      ', status, home_score, away_score', ['finished', 2, 1],
    );
    matchIds.m5 = await insertMatch(
      editionId, 5, 'Vasco', 'Portuguesa', '2099-01-31T19:00:00.000Z',
      ', status', ['cancelled'],
    );
    matchIds.m6 = await insertMatch(editionId, 6, 'Vasco', 'Americano', null, ', kickoff_date', ['2099-02-06']);
    matchIds.m7 = await insertMatch(
      editionId, 1, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z',
      ', home_score, away_score', [2, 0],
    );
    matchIds.m8 = await insertMatch(editionId, 7, 'Vasco', 'Boavista', '2099-02-06T19:00:00.000Z');
    matchIds.m9 = await insertMatch(edition2Id, 2, 'Vasco', 'Flamengo', '2099-01-20T19:00:00.000Z');

    await createProfile('token-usuario-a', 'Zeca', '(21) 99999-0010');
    await createProfile('token-usuario-b', 'Beto', '(21) 99999-0011');
    // USER_C fica SEM perfil de propósito (teste i).
  });

  afterAll(async () => {
    if (editionId) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    if (edition2Id) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [edition2Id]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B, USER_C],
    ]);
    setAuthVerifier(null);
    await pool.end();
  });

  it('(a) POST cria palpite: 200, created true, placar + jogo embutido', async () => {
    const res = await postPrediction('token-usuario-a', {
      match_id: matchIds.m1, home_score: 2, away_score: 1,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.created).toBe(true);
    expect(body.prediction.user_id).toBe(USER_A);
    expect(body.prediction.match_id).toBe(matchIds.m1);
    expect(body.prediction.home_score).toBe(2);
    expect(body.prediction.away_score).toBe(1);
    expect(body.prediction.locked_at).toBeNull();
    expect(body.prediction.match.home_team).toBe('Vasco');
    expect(body.prediction.match.away_team).toBe('Madureira');
    expect(body.prediction.match.status).toBe('scheduled');
    const rows = await queryWithDeadlockRetry(pool,
      'SELECT COUNT(*) AS n FROM bolao_predictions WHERE user_id = $1 AND match_id = $2',
      [USER_A, matchIds.m1],
    );
    expect(Number(rows.rows[0].n)).toBe(1);
  });

  it('(b) POST upsert antes do apito: created false, placar alterado, 1 linha só', async () => {
    const res = await postPrediction('token-usuario-a', {
      match_id: matchIds.m1, home_score: 3, away_score: 0,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.created).toBe(false);
    expect(body.prediction.home_score).toBe(3);
    expect(body.prediction.away_score).toBe(0);
    expect(body.prediction.id).toBeTruthy();
    const rows = await queryWithDeadlockRetry<{ home_score: number; away_score: number }>(pool,
      'SELECT home_score, away_score FROM bolao_predictions WHERE user_id = $1 AND match_id = $2',
      [USER_A, matchIds.m1],
    );
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0].home_score).toBe(3);
    expect(rows.rows[0].away_score).toBe(0);
  });

  it('(c) POST após o kickoff → 409 (criação e alteração; original intacto)', async () => {
    // Criação em jogo com apito passado.
    const create = await postPrediction('token-usuario-a', {
      match_id: matchIds.m3, home_score: 1, away_score: 1,
    });
    expect(create.statusCode).toBe(409);
    // Alteração: palpite criado com apito futuro, depois o apito
    // "passa" (o jogo é movido para o passado no banco).
    const first = await postPrediction('token-usuario-a', {
      match_id: matchIds.m8, home_score: 2, away_score: 1,
    });
    expect(first.statusCode).toBe(200);
    await queryWithDeadlockRetry(pool,
      "UPDATE bolao_matches SET kickoff_at = '2020-01-01T19:00:00.000Z' WHERE id = $1",
      [matchIds.m8],
    );
    const update = await postPrediction('token-usuario-a', {
      match_id: matchIds.m8, home_score: 0, away_score: 0,
    });
    expect(update.statusCode).toBe(409);
    const rows = await queryWithDeadlockRetry<{ home_score: number; away_score: number }>(pool,
      'SELECT home_score, away_score FROM bolao_predictions WHERE user_id = $1 AND match_id = $2',
      [USER_A, matchIds.m8],
    );
    expect(rows.rows[0].home_score).toBe(2);
    expect(rows.rows[0].away_score).toBe(1);
  });

  it('(d) POST em jogo finalizado, cancelado ou com resultado → 409', async () => {
    const finished = await postPrediction('token-usuario-a', {
      match_id: matchIds.m4, home_score: 2, away_score: 1,
    });
    expect(finished.statusCode).toBe(409);
    const cancelled = await postPrediction('token-usuario-a', {
      match_id: matchIds.m5, home_score: 2, away_score: 1,
    });
    expect(cancelled.statusCode).toBe(409);
    // Agendado, mas com resultado registrado (cinto + suspensório).
    const withResult = await postPrediction('token-usuario-a', {
      match_id: matchIds.m7, home_score: 2, away_score: 0,
    });
    expect(withResult.statusCode).toBe(409);
    // Nada foi gravado nesses jogos.
    const rows = await queryWithDeadlockRetry(pool,
      'SELECT COUNT(*) AS n FROM bolao_predictions WHERE user_id = $1 AND match_id = ANY($2::uuid[])',
      [USER_A, [matchIds.m4, matchIds.m5, matchIds.m7]],
    );
    expect(Number(rows.rows[0].n)).toBe(0);
  });

  it('(e) POST em jogo com kickoff_at NULL → 200 (decisão B3: sem hora, sem trava)', async () => {
    const res = await postPrediction('token-usuario-a', {
      match_id: matchIds.m6, home_score: 1, away_score: 0,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.created).toBe(true);
    expect(body.prediction.match.kickoff_at).toBeNull();
    expect(body.prediction.match.kickoff_date).toBe('2099-02-06');
  });

  it('(f) POST placar inválido → 400 (negativo, decimal, string, ausente)', async () => {
    const cases: Record<string, unknown>[] = [
      { match_id: matchIds.m2, home_score: -1, away_score: 1 },
      { match_id: matchIds.m2, home_score: 2.5, away_score: 1 },
      { match_id: matchIds.m2, home_score: '2', away_score: 1 },
      { match_id: matchIds.m2, home_score: 2 },
      { match_id: matchIds.m2, away_score: 1 },
      { home_score: 2, away_score: 1 },
    ];
    for (const payload of cases) {
      const res = await postPrediction('token-usuario-a', payload);
      expect(res.statusCode).toBe(400);
    }
    // 0x0 é placar válido.
    const zero = await postPrediction('token-usuario-a', {
      match_id: matchIds.m2, home_score: 0, away_score: 0,
    });
    expect(zero.statusCode).toBe(200);
  });

  it('(g) POST jogo inexistente → 404; match_id malformado → 400', async () => {
    const missing = await postPrediction('token-usuario-a', {
      match_id: randomUUID(), home_score: 2, away_score: 1,
    });
    expect(missing.statusCode).toBe(404);
    const malformed = await postPrediction('token-usuario-a', {
      match_id: 'nao-e-uuid', home_score: 2, away_score: 1,
    });
    expect(malformed.statusCode).toBe(400);
  });

  it('(h) POST sem token / com token inválido → 401', async () => {
    const noToken = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      payload: { match_id: matchIds.m2, home_score: 2, away_score: 1 },
    });
    expect(noToken.statusCode).toBe(401);
    const badToken = await app.inject({
      method: 'POST', url: '/bolao/predictions',
      headers: { authorization: 'Bearer token-que-nao-existe' },
      payload: { match_id: matchIds.m2, home_score: 2, away_score: 1 },
    });
    expect(badToken.statusCode).toBe(401);
  });

  it('(i) POST sem perfil completo → 409; após criar o perfil, 200', async () => {
    const noProfile = await postPrediction('token-usuario-c', {
      match_id: matchIds.m2, home_score: 2, away_score: 1,
    });
    expect(noProfile.statusCode).toBe(409);
    await createProfile('token-usuario-c', 'Rui', '(21) 99999-0012');
    const withProfile = await postPrediction('token-usuario-c', {
      match_id: matchIds.m2, home_score: 2, away_score: 1,
    });
    expect(withProfile.statusCode).toBe(200);
  });

  it('(j) POST com scorer_player_id → 400; null explícito é aceito', async () => {
    const withScorer = await postPrediction('token-usuario-b', {
      match_id: matchIds.m2, home_score: 2, away_score: 1,
      scorer_player_id: randomUUID(),
    });
    expect(withScorer.statusCode).toBe(400);
    const nullScorer = await postPrediction('token-usuario-b', {
      match_id: matchIds.m2, home_score: 2, away_score: 1,
      scorer_player_id: null,
    });
    expect(nullScorer.statusCode).toBe(200);
  });

  it('(k) GET lista SÓ os meus palpites, com filtros; sem token → 401', async () => {
    // B já palpitou m2 no teste (j); A palpitou m2 no teste (f).
    // A palpita também na edição 2 (m9).
    const ed2 = await postPrediction('token-usuario-a', {
      match_id: matchIds.m9, home_score: 1, away_score: 1,
    });
    expect(ed2.statusCode).toBe(200);

    const all = await app.inject({
      method: 'GET', url: '/bolao/predictions',
      headers: authHeaders('token-usuario-a'),
    });
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as Record<string, any>;
    // Só os de A (m1, m8, m6, m2, m9) — nada de B nem de C.
    expect(allBody.predictions.length).toBe(5);
    expect(allBody.predictions.every((p: any) => p.user_id === USER_A)).toBe(true);

    const byMatch = await app.inject({
      method: 'GET', url: `/bolao/predictions?match_id=${matchIds.m2}`,
      headers: authHeaders('token-usuario-a'),
    });
    expect(byMatch.statusCode).toBe(200);
    expect((byMatch.json() as Record<string, any>).predictions.length).toBe(1);

    const byEdition = await app.inject({
      method: 'GET', url: `/bolao/predictions?edition_id=${edition2Id}`,
      headers: authHeaders('token-usuario-a'),
    });
    expect(byEdition.statusCode).toBe(200);
    const edBody = byEdition.json() as Record<string, any>;
    expect(edBody.predictions.length).toBe(1);
    expect(edBody.predictions[0].match.edition_id).toBe(edition2Id);

    const badFilter = await app.inject({
      method: 'GET', url: '/bolao/predictions?match_id=nao-e-uuid',
      headers: authHeaders('token-usuario-a'),
    });
    expect(badFilter.statusCode).toBe(400);

    const noToken = await app.inject({ method: 'GET', url: '/bolao/predictions' });
    expect(noToken.statusCode).toBe(401);
  });

  it('(l) dois usuários podem palpitar o mesmo jogo', async () => {
    // A já palpitou m1 nos testes (a)/(b); B palpita o mesmo jogo.
    const res = await postPrediction('token-usuario-b', {
      match_id: matchIds.m1, home_score: 1, away_score: 1,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Record<string, any>).created).toBe(true);
    const rows = await queryWithDeadlockRetry(pool,
      'SELECT COUNT(*) AS n FROM bolao_predictions WHERE match_id = $1',
      [matchIds.m1],
    );
    expect(Number(rows.rows[0].n)).toBe(2);
  });

  it('(m) 503 sem SUPABASE_URL configurado', async () => {
    const savedUrl = process.env.SUPABASE_URL;
    const savedKey = process.env.SUPABASE_ANON_KEY;
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_ANON_KEY;
      const res = await postPrediction('token-usuario-a', {
        match_id: matchIds.m2, home_score: 2, away_score: 1,
      });
      expect(res.statusCode).toBe(503);
    } finally {
      if (savedUrl !== undefined) process.env.SUPABASE_URL = savedUrl;
      if (savedKey !== undefined) process.env.SUPABASE_ANON_KEY = savedKey;
    }
  });

  it('(n) o alias /api/bolao/predictions funciona (POST e GET)', async () => {
    const created = await postPrediction('token-usuario-b', {
      match_id: matchIds.m9, home_score: 0, away_score: 2,
    }, '/api/bolao/predictions');
    expect(created.statusCode).toBe(200);
    const listed = await app.inject({
      method: 'GET', url: '/api/bolao/predictions',
      headers: authHeaders('token-usuario-b'),
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as Record<string, any>).predictions.length).toBe(3);
  });
});
