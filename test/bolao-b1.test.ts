// bolao-b1.test.ts — cadastro do Bolão (etapa B1, migration 012).
// Teste de integração REAL contra o Postgres local + HTTP (mesmo
// padrão de test/bolao-b0.test.ts e test/takedowns.test.ts). Se o
// banco não estiver acessível, o bloco é pulado com aviso.
//
// O que é pinado aqui:
//   (a) migration 012 aplica 2x e cria bolao_points_history, as
//       colunas em users e o RLS (pg_class + pg_policies);
//   (b) POST /bolao/profile cria o usuário com id=sub (JWT) e
//       GET /bolao/me devolve o perfil;
//   (c) validações 400: nome curto, telefone inválido, sem
//       confirmação de 18+ (D6);
//   (d) 409 quando o e-mail do JWT já pertence a outro id;
//   (e) isolamento via auth stubada: A não lê/atualiza o perfil
//       de B (cada um só vê o próprio);
//   (f) RLS nível banco: como role authenticated com claims de A,
//       SELECT em users/predictions/scoring/history de B retorna
//       vazio; sem claims, nada pessoal retorna; anon só lê o
//       catálogo;
//   (g) history vazio para usuário novo e preenchido após insert
//       simulando a B4;
//   (h) ranking público: exige edition_id, ordena com desempate
//       (total → exatos → artilheiros → vencedores → nome) e NÃO
//       expõe e-mail/telefone;
//   (i) 401 sem token / com token inválido; 503 sem SUPABASE_URL
//       configurado (o ranking é público e não é afetado).
//
// Auth stubada: o verificador real (GET ${SUPABASE_URL}/auth/v1/user)
// é substituído por setAuthVerifier — nenhum teste aqui faz rede.
// SUPABASE_URL/ANON_KEY recebem valores falsos só para o 503 não
// disparar fora do teste (i).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setAuthVerifier } from '../src/bolao/auth.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

// Valores FALSOS, só para o servidor considerar a auth configurada
// fora do teste de 503 (o verificador é stubado; nada sai à rede).
process.env.SUPABASE_URL = 'https://bolao-b1-teste.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-key-falsa-de-teste';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b1.test: Postgres indisponivel (${String(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão de bolao-b0.test.ts: aplica 001–012 (idempotentes),
  // com retry só na corrida conhecida de DDL entre arquivos de teste.
  const dir = path.resolve(process.cwd(), 'db', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await pool.query(sql);
        break;
      } catch (err) {
        const msg = String(err);
        const isRace = msg.includes('pg_type_typname_nsp_index') && attempt < 2;
        if (!isRace) throw err;
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
  }
}

// Subs (ids) dos usuários de teste — um UUID fixo por usuário, para
// o stub mapear token → { id, email } como o Supabase faria.
const USER_A = randomUUID(); // Zeca
const USER_B = randomUUID(); // Beto
const USER_C = randomUUID(); // Rui
const USER_D = randomUUID(); // Ana
const USER_F = randomUUID(); // Celia
const USER_G = randomUUID(); // Guto (perfil criado do zero no teste b)
const USER_H = randomUUID(); // e-mail colidido no teste (d)

const TOKENS: Record<string, { id: string; email: string }> = {
  'token-usuario-a': { id: USER_A, email: 'usuario-a@exemplo.local' },
  'token-usuario-b': { id: USER_B, email: 'usuario-b@exemplo.local' },
  'token-usuario-c': { id: USER_C, email: 'usuario-c@exemplo.local' },
  'token-usuario-d': { id: USER_D, email: 'usuario-d@exemplo.local' },
  'token-usuario-f': { id: USER_F, email: 'usuario-f@exemplo.local' },
  'token-usuario-g': { id: USER_G, email: 'usuario-g@exemplo.local' },
  'token-usuario-colisao': { id: USER_H, email: 'colisao@exemplo.local' },
};

const EDITION_NAME = 'BOLAO-B1-TESTE Carioca';
const EDITION_SEASON = '2099';

function profilePayload(name: string, phone: string, ageConfirmed = true) {
  return { name, phone, age_confirmed: ageConfirmed };
}

describe.skipIf(!dbAvailable)('bolão B1 — cadastro (Postgres real + HTTP)', () => {
  let pool: pg.Pool;
  let app: import('fastify').FastifyInstance;
  let editionId = '';
  let edition2Id = '';
  const matchIds: string[] = [];
  // Jogos da edição 2: massa dos testes (f)/(g), para os scorings
  // deles NÃO contaminarem o ranking do teste (h).
  const match2Ids: string[] = [];

  function authHeaders(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  async function createProfile(token: string, name: string, phone: string) {
    const res = await app.inject({
      method: 'POST', url: '/bolao/profile',
      headers: authHeaders(token),
      payload: profilePayload(name, phone),
    });
    expect(res.statusCode).toBe(200);
    return res.json() as Record<string, any>;
  }

  async function insertPrediction(
    userId: string,
    matchId: string,
    homeScore = 2,
    awayScore = 1,
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO bolao_predictions (user_id, match_id, home_score, away_score)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, matchId, homeScore, awayScore],
    );
    return rows[0].id;
  }

  async function insertScoring(
    predictionId: string,
    total: number,
    score: number,
    winner: number,
    scorer: number,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer, scored_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [predictionId, total, score, winner, scorer],
    );
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);
    // Auth stubada: token → usuário, sem rede.
    setAuthVerifier(async (token) => TOKENS[token] ?? null);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    const edition = await pool.query<{ id: string }>(
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;
    for (let i = 1; i <= 6; i++) {
      const match = await pool.query<{ id: string }>(
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
         VALUES ($1, $2, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z') RETURNING id`,
        [editionId, i],
      );
      matchIds.push(match.rows[0].id);
    }
    // Edição 2 (só para os testes de RLS e histórico): os scorings
    // dela não entram no ranking da edição 1.
    const edition2 = await pool.query<{ id: string }>(
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-B1-TESTE Outra', '2099', 'draft') RETURNING id`,
      [],
    );
    edition2Id = edition2.rows[0].id;
    for (let i = 1; i <= 2; i++) {
      const match = await pool.query<{ id: string }>(
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
         VALUES ($1, $2, 'Vasco', 'Flamengo', '2099-01-20T19:00:00.000Z') RETURNING id`,
        [edition2Id, i],
      );
      match2Ids.push(match.rows[0].id);
    }
  });

  afterAll(async () => {
    // A cascata apaga jogos, palpites, apuração e histórico; os
    // usuários de teste são apagados à parte.
    if (editionId) {
      await pool.query('DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    if (edition2Id) {
      await pool.query('DELETE FROM bolao_editions WHERE id = $1', [edition2Id]);
    }
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B, USER_C, USER_D, USER_F, USER_G, USER_H],
    ]);
    setAuthVerifier(null);
    await pool.end();
  });

  it('(a) migration 012 aplica 2x, cria history + colunas e liga o RLS', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '012_bolao_cadastro.sql'),
      'utf8',
    );
    await pool.query(sql);
    await pool.query(sql);
    const tables = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'bolao_points_history'`,
    );
    expect(Number(tables.rows[0].n)).toBe(1);
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users'
          AND column_name IN ('name', 'phone', 'age_confirmed', 'age_confirmed_at')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual([
      'age_confirmed', 'age_confirmed_at', 'name', 'phone',
    ]);
    // RLS habilitado nas 7 tabelas (pg_class.relrowsecurity).
    const rls = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM pg_class
        WHERE relname IN ('users', 'bolao_editions', 'bolao_matches',
                          'bolao_match_players', 'bolao_predictions',
                          'bolao_scoring', 'bolao_points_history')
          AND relrowsecurity`,
    );
    expect(Number(rls.rows[0].n)).toBe(7);
    // Policies criadas (ao menos uma por tabela).
    const policies = await pool.query<{ tablename: string; n: string }>(
      `SELECT tablename, COUNT(*) AS n FROM pg_policies
        WHERE tablename IN ('users', 'bolao_editions', 'bolao_matches',
                            'bolao_match_players', 'bolao_predictions',
                            'bolao_scoring', 'bolao_points_history')
        GROUP BY tablename`,
    );
    expect(policies.rows.length).toBe(7);
  });

  it('(b) profile cria o usuário com id=sub e GET /bolao/me devolve o perfil', async () => {
    const before = await pool.query('SELECT id FROM users WHERE id = $1', [USER_G]);
    expect(before.rows.length).toBe(0);
    const created = await createProfile('token-usuario-g', 'Guto Teste', '(21) 99999-0001');
    expect(created.profile.id).toBe(USER_G);
    expect(created.profile.email).toBe('usuario-g@exemplo.local');
    expect(created.profile.name).toBe('Guto Teste');
    expect(created.profile.phone).toBe('(21) 99999-0001');
    expect(created.profile.age_confirmed).toBe(true);
    expect(created.profile.age_confirmed_at).toBeTruthy();
    const me = await app.inject({
      method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-g'),
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as Record<string, any>).profile.id).toBe(USER_G);
    // Atualização: o mesmo sub atualiza a própria linha (upsert).
    const updated = await createProfile('token-usuario-g', 'Guto Atualizado', '+55 (21) 98888-0002');
    expect(updated.profile.id).toBe(USER_G);
    expect(updated.profile.name).toBe('Guto Atualizado');
    expect(updated.profile.phone).toBe('+55 (21) 98888-0002');
  });

  it('(c) profile rejeita nome curto, telefone inválido e falta de 18+ (400)', async () => {
    const shortName = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: profilePayload('A', '(21) 99999-0001'),
    });
    expect(shortName.statusCode).toBe(400);
    const badPhone = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: profilePayload('Guto Teste', '123'),
    });
    expect(badPhone.statusCode).toBe(400);
    const noAge = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: profilePayload('Guto Teste', '(21) 99999-0001', false),
    });
    expect(noAge.statusCode).toBe(400);
    const missingAge = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: { name: 'Guto Teste', phone: '(21) 99999-0001' },
    });
    expect(missingAge.statusCode).toBe(400);
  });

  it('(d) profile responde 409 quando o e-mail já pertence a outro id', async () => {
    const otherId = randomUUID();
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      otherId, 'colisao@exemplo.local',
    ]);
    try {
      const res = await app.inject({
        method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-colisao'),
        payload: profilePayload('Outro Nome', '(21) 99999-0003'),
      });
      expect(res.statusCode).toBe(409);
      // Nenhum usuário com id=sub foi criado pelo 409.
      const mine = await pool.query('SELECT id FROM users WHERE id = $1', [USER_H]);
      expect(mine.rows.length).toBe(0);
    } finally {
      await pool.query('DELETE FROM users WHERE id = $1', [otherId]);
    }
  });

  it('(e) isolamento: A não lê o perfil nem o histórico de B', async () => {
    await createProfile('token-usuario-a', 'Zeca', '(21) 99999-0010');
    await createProfile('token-usuario-b', 'Beto', '(21) 99999-0011');
    const meA = await app.inject({
      method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-a'),
    });
    expect(meA.statusCode).toBe(200);
    const profileA = (meA.json() as Record<string, any>).profile;
    expect(profileA.id).toBe(USER_A);
    expect(profileA.name).toBe('Zeca');
    expect(profileA.email).toBe('usuario-a@exemplo.local');
    const meB = await app.inject({
      method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-b'),
    });
    expect((meB.json() as Record<string, any>).profile.id).toBe(USER_B);
    expect((meB.json() as Record<string, any>).profile.name).toBe('Beto');
    // C nunca criou perfil: 404 (não vaza nada de A ou B).
    const meC = await app.inject({
      method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-c'),
    });
    expect(meC.statusCode).toBe(404);
  });

  it('(f) RLS: authenticated com claims de A só vê os dados de A; sem claims, nada pessoal', async () => {
    // Massa: A e B com palpite + apuração no jogo 1 da edição 2.
    const predA = await insertPrediction(USER_A, match2Ids[0]);
    const predB = await insertPrediction(USER_B, match2Ids[0]);
    await insertScoring(predA, 15, 10, 0, 5);
    await insertScoring(predB, 3, 0, 3, 0);

    const client = await pool.connect();
    try {
      await client.query('SET ROLE authenticated');
      // Claims de A: só a linha de A em users, só o palpite e a
      // apuração de A; o catálogo continua visível.
      await client.query("SELECT set_config('request.jwt.claims', $1, false)", [
        JSON.stringify({ sub: USER_A }),
      ]);
      const usersA = await client.query<{ id: string }>('SELECT id FROM users');
      expect(usersA.rows.map((r) => r.id)).toEqual([USER_A]);
      const predsA = await client.query<{ id: string }>('SELECT id FROM bolao_predictions');
      expect(predsA.rows.map((r) => r.id)).toEqual([predA]);
      const scoringA = await client.query<{ prediction_id: string }>(
        'SELECT prediction_id FROM bolao_scoring',
      );
      expect(scoringA.rows.map((r) => r.prediction_id)).toEqual([predA]);
      const historyA = await client.query('SELECT id FROM bolao_points_history');
      expect(historyA.rows.length).toBe(0);
      const editions = await client.query('SELECT id FROM bolao_editions');
      expect(editions.rows.map((r) => r.id)).toEqual(
        expect.arrayContaining([editionId, edition2Id]),
      );

      // Sem claims: nada pessoal retorna (auth.uid() NULL).
      await client.query("SELECT set_config('request.jwt.claims', '', false)");
      const usersNone = await client.query('SELECT id FROM users');
      expect(usersNone.rows.length).toBe(0);
      const predsNone = await client.query('SELECT id FROM bolao_predictions');
      expect(predsNone.rows.length).toBe(0);
      const scoringNone = await client.query('SELECT prediction_id FROM bolao_scoring');
      expect(scoringNone.rows.length).toBe(0);
      // O catálogo continua público mesmo sem claims.
      const editionsNone = await client.query('SELECT id FROM bolao_editions');
      expect(editionsNone.rows.map((r) => r.id)).toEqual(
        expect.arrayContaining([editionId, edition2Id]),
      );
    } finally {
      await client.query("SELECT set_config('request.jwt.claims', '', false)");
      await client.query('RESET ROLE');
      client.release();
    }

    // Role anon: lê o catálogo, mas NÃO tem acesso às tabelas pessoais.
    const anon = await pool.connect();
    try {
      await anon.query('SET ROLE anon');
      const editions = await anon.query('SELECT id FROM bolao_editions');
      expect(editions.rows.map((r) => r.id)).toEqual(
        expect.arrayContaining([editionId, edition2Id]),
      );
      await expect(anon.query('SELECT id FROM users')).rejects.toThrow(
        /permission denied|insufficient privilege/i,
      );
      await expect(anon.query('SELECT id FROM bolao_predictions')).rejects.toThrow(
        /permission denied|insufficient privilege/i,
      );
    } finally {
      await anon.query('RESET ROLE');
      anon.release();
    }
  });

  it('(g) history vazio para usuário novo; preenchido após insert simulando a B4', async () => {
    // C nunca teve lançamento: vazio.
    await createProfile('token-usuario-c', 'Rui', '(21) 99999-0012');
    const empty = await app.inject({
      method: 'GET', url: '/bolao/me/history', headers: authHeaders('token-usuario-c'),
    });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as Record<string, any>).history).toEqual([]);

    // Simulação da B4: palpite de C no jogo 2 da edição 2 + scoring
    // + history (a B4 escreverá as duas tabelas na mesma transação).
    const predC = await insertPrediction(USER_C, match2Ids[1]);
    await insertScoring(predC, 10, 10, 0, 0);
    await pool.query(
      `INSERT INTO bolao_points_history
         (user_id, edition_id, match_id, prediction_id,
          points_total, points_score, points_winner, points_scorer, scored_at)
       VALUES ($1, $2, $3, $4, 10, 10, 0, 0, now())`,
      [USER_C, edition2Id, match2Ids[1], predC],
    );
    const filled = await app.inject({
      method: 'GET', url: '/bolao/me/history', headers: authHeaders('token-usuario-c'),
    });
    expect(filled.statusCode).toBe(200);
    const history = (filled.json() as Record<string, any>).history as Array<Record<string, any>>;
    expect(history.length).toBe(1);
    expect(history[0].points_total).toBe(10);
    expect(history[0].points_score).toBe(10);
    expect(history[0].match.home_team).toBe('Vasco');
    expect(history[0].match.away_team).toBe('Flamengo');
    expect(history[0].match.id).toBe(match2Ids[1]);
    // A não vê o histórico de C.
    const other = await app.inject({
      method: 'GET', url: '/bolao/me/history', headers: authHeaders('token-usuario-a'),
    });
    const historyA = (other.json() as Record<string, any>).history as Array<Record<string, any>>;
    expect(historyA.every((h) => h.match.id !== match2Ids[1])).toBe(true);
  });

  it('(h) ranking: exige edition_id, ordena com desempate e não expõe e-mail/telefone', async () => {
    // Massa (totais iguais para forçar o desempate):
    // - Ana (D): jogo 1 = 15 (exatos 10, artilheiros 5, vencedores 0)
    // - Zeca (A): jogo 1 = 15 (exatos 10, artilheiros 5, vencedores 0)
    //   → empate total: nome ASC decide (Ana antes de Zeca).
    // - Beto (B): jogos 1–3 = 5 + 5 + 5 = 15 (exatos 0, artilheiros 15)
    //   → perde para A/D nos exatos.
    // - Celia (F): jogos 1–5 = 3 × 5 = 15 (exatos 0, artilheiros 0)
    //   → perde para B nos artilheiros.
    // - Rui (C): jogo 3 = 13 (exatos 10, vencedores 3) → último, por total.
    await createProfile('token-usuario-d', 'Ana', '(21) 99999-0013');
    await createProfile('token-usuario-f', 'Celia', '(21) 99999-0014');
    const predD = await insertPrediction(USER_D, matchIds[0]);
    await insertScoring(predD, 15, 10, 0, 5);
    const predA = await insertPrediction(USER_A, matchIds[0]);
    await insertScoring(predA, 15, 10, 0, 5);
    const predB1 = await insertPrediction(USER_B, matchIds[1]);
    const predB2 = await insertPrediction(USER_B, matchIds[2]);
    const predB3 = await insertPrediction(USER_B, matchIds[3]);
    await insertScoring(predB1, 5, 0, 0, 5);
    await insertScoring(predB2, 5, 0, 0, 5);
    await insertScoring(predB3, 5, 0, 0, 5);
    const predF1 = await insertPrediction(USER_F, matchIds[0]);
    const predF2 = await insertPrediction(USER_F, matchIds[1]);
    const predF3 = await insertPrediction(USER_F, matchIds[2]);
    const predF4 = await insertPrediction(USER_F, matchIds[3]);
    const predF5 = await insertPrediction(USER_F, matchIds[4]);
    for (const p of [predF1, predF2, predF3, predF4, predF5]) {
      await insertScoring(p, 3, 0, 3, 0);
    }
    const predC = await insertPrediction(USER_C, matchIds[2]);
    await insertScoring(predC, 13, 10, 3, 0);

    // Sem edition_id → 400; UUID inválido → 400.
    const noEdition = await app.inject({ method: 'GET', url: '/bolao/ranking' });
    expect(noEdition.statusCode).toBe(400);
    const badEdition = await app.inject({
      method: 'GET', url: '/bolao/ranking?edition_id=nao-e-uuid',
    });
    expect(badEdition.statusCode).toBe(400);

    // Ranking público: sem token, 200.
    const first = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionId}`,
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');
    const body = first.json() as Record<string, any>;
    expect(body.edition_id).toBe(editionId);
    const names = (body.ranking as Array<Record<string, any>>).map((r) => r.display_name);
    expect(names).toEqual(['Ana', 'Zeca', 'Beto', 'Celia', 'Rui']);
    const positions = (body.ranking as Array<Record<string, any>>).map((r) => r.position);
    expect(positions).toEqual([1, 2, 3, 4, 5]);
    const totals = (body.ranking as Array<Record<string, any>>).map((r) => r.points_total);
    expect(totals).toEqual([15, 15, 15, 15, 13]);
    // Nada de e-mail/telefone em nenhuma linha.
    const raw = JSON.stringify(body.ranking);
    expect(raw).not.toContain('@exemplo.local');
    expect(raw).not.toContain('99999');
    for (const row of body.ranking as Array<Record<string, any>>) {
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('phone');
      expect(row).not.toHaveProperty('user_id');
    }
    // Segunda chamada: cache (60 s).
    const second = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionId}`,
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
  });

  it('(i) 401 sem token / com token inválido; 503 sem SUPABASE_URL configurado', async () => {
    const noToken = await app.inject({ method: 'POST', url: '/bolao/profile', payload: {} });
    expect(noToken.statusCode).toBe(401);
    const noTokenMe = await app.inject({ method: 'GET', url: '/bolao/me' });
    expect(noTokenMe.statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'POST', url: '/bolao/profile',
      headers: { authorization: 'Bearer token-que-nao-existe' },
      payload: profilePayload('Zeca', '(21) 99999-0010'),
    });
    expect(wrong.statusCode).toBe(401);
    // 503: sem SUPABASE_URL/ANON_KEY (restaura no finally).
    const savedUrl = process.env.SUPABASE_URL;
    const savedKey = process.env.SUPABASE_ANON_KEY;
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_ANON_KEY;
      const down = await app.inject({
        method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-a'),
      });
      expect(down.statusCode).toBe(503);
    } finally {
      if (savedUrl !== undefined) process.env.SUPABASE_URL = savedUrl;
      if (savedKey !== undefined) process.env.SUPABASE_ANON_KEY = savedKey;
    }
    // Ranking continua público mesmo com auth fora do ar.
    const ranking = await app.inject({
      method: 'GET', url: `/bolao/ranking?edition_id=${editionId}`,
    });
    expect(ranking.statusCode).toBe(200);
  });
});
