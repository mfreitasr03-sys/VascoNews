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
//       (total → exatos → vencedores, sem o critério de
//       artilheiro — retirado por decisão de Marlon, 2026-12-09
//       ~21:41 -03) e NÃO expõe e-mail/telefone; empate total =
//       MESMA posição (ex aequo, RANK() — decisão de Marlon,
//       2026-12-09 ~22:00 -03: o nome NÃO desempata; o empate
//       persistente é decidido por sorteio público, ver
//       docs/DECISOES.md);
//   (i) 401 sem token / com token inválido; 503 sem SUPABASE_URL
//       configurado (o ranking é público e não é afetado).
//   Correções da auditoria da PR #29 (testes j–n):
//   (j) nome com 121 caracteres → 400; com 120 → 200;
//   (k) upsert sem e-mail no JWT preserva o e-mail existente;
//   (l) corrida 409: unique violation (23505) no INSERT responde
//       409 e não 500 (simulada com trigger que levanta 23505);
//   (m) migration 012 reaplicada 2x com a checagem por tabela
//       (pg_constraint + pg_class/conrelid) e o CHECK de 120
//       caracteres no banco;
//   (n) token revogado rejeitado imediatamente: o stub passa a
//       devolver null na 2ª chamada e a 2ª requisição é 401 —
//       sem cache de verificação não há janela de aceitação.
//
// Auth stubada: o verificador real (GET ${SUPABASE_URL}/auth/v1/user)
// é substituído por setAuthVerifier — nenhum teste aqui faz rede.
// SUPABASE_URL/ANON_KEY recebem valores falsos só para o 503 não
// disparar fora do teste (i).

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
process.env.SUPABASE_URL = 'https://bolao-b1-teste.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-key-falsa-de-teste';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`bolao-b1.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão de bolao-b0.test.ts: aplica 001–012 (idempotentes),
  // com retry nas corridas conhecidas de DDL entre arquivos de teste.
  const dir = path.resolve(process.cwd(), 'db', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    await applySqlWithRetry(pool, sql);
  }
}

// Aplica um arquivo SQL com retry nas corridas CONHECIDAS de DDL
// entre arquivos de teste (que aplicam as migrations em paralelo):
//   - 'pg_type_typname_nsp_index' (retry original deste arquivo);
//   - deadlock (40P01): duas sessões aplicando DDL nas mesmas
//     tabelas travam por ordem de locks — o Postgres aborta uma e
//     o retry reaplica (idempotente). Visto na suite completa
//     (B2: deadlock na 013; B1 (a): deadlock na 012).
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
const USER_C = randomUUID(); // Rui
const USER_D = randomUUID(); // Ana
const USER_F = randomUUID(); // Celia
const USER_G = randomUUID(); // Guto (perfil criado do zero no teste b)
const USER_H = randomUUID(); // e-mail colidido no teste (d)
const USER_J = randomUUID(); // upsert sem e-mail no JWT (k)
const USER_K = randomUUID(); // corrida 409 simulada (l)
const USER_R = randomUUID(); // token revogado (n)

const TOKENS: Record<string, { id: string; email: string | null }> = {
  'token-usuario-a': { id: USER_A, email: 'usuario-a@exemplo.local' },
  'token-usuario-b': { id: USER_B, email: 'usuario-b@exemplo.local' },
  'token-usuario-c': { id: USER_C, email: 'usuario-c@exemplo.local' },
  'token-usuario-d': { id: USER_D, email: 'usuario-d@exemplo.local' },
  'token-usuario-f': { id: USER_F, email: 'usuario-f@exemplo.local' },
  'token-usuario-g': { id: USER_G, email: 'usuario-g@exemplo.local' },
  'token-usuario-colisao': { id: USER_H, email: 'colisao@exemplo.local' },
  'token-usuario-j': { id: USER_J, email: 'usuario-j@exemplo.local' },
  'token-corrida': { id: USER_K, email: 'corrida-409@exemplo.local' },
  'token-revogavel': { id: USER_R, email: 'revogavel@exemplo.local' },
};

// Stub nomeado (restaurável): o teste (n) o substitui
// temporariamente por um verificador que revoga o token.
async function tokenStub(token: string) {
  return TOKENS[token] ?? null;
}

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
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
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
    await queryWithDeadlockRetry(pool,
      `INSERT INTO bolao_scoring (prediction_id, points_total, points_score, points_winner, points_scorer, scored_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [predictionId, total, score, winner, scorer],
    );
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await applyMigrations(pool);
    // Auth stubada: token → usuário, sem rede.
    setAuthVerifier(tokenStub);

    const { default: serverApp } = await import('../src/server.js');
    app = serverApp;
    await app.ready();

    // Resto de rodada interrompida: mesmos e-mails, outros ids
    // (randomUUID a cada rodada) — sem isto a criação de perfil bate
    // no UNIQUE de users.email e responde 409. Os e-mails usuario-*
    // são exclusivos deste arquivo (b3/b3-parte2 usam prefixo próprio).
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE email = ANY($1::text[])', [
      Object.values(TOKENS).map((t) => t.email).filter(Boolean),
    ]);

    const edition = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ($1, $2, 'draft') RETURNING id`,
      [EDITION_NAME, EDITION_SEASON],
    );
    editionId = edition.rows[0].id;
    for (let i = 1; i <= 6; i++) {
      const match = await queryWithDeadlockRetry<{ id: string }>(pool,
        `INSERT INTO bolao_matches (edition_id, round, home_team, away_team, kickoff_at)
         VALUES ($1, $2, 'Vasco', 'Madureira', '2099-01-13T19:00:00.000Z') RETURNING id`,
        [editionId, i],
      );
      matchIds.push(match.rows[0].id);
    }
    // Edição 2 (só para os testes de RLS e histórico): os scorings
    // dela não entram no ranking da edição 1.
    const edition2 = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO bolao_editions (name, season, status)
       VALUES ('BOLAO-B1-TESTE Outra', '2099', 'draft') RETURNING id`,
      [],
    );
    edition2Id = edition2.rows[0].id;
    for (let i = 1; i <= 2; i++) {
      const match = await queryWithDeadlockRetry<{ id: string }>(pool,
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
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [editionId]);
    }
    if (edition2Id) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM bolao_editions WHERE id = $1', [edition2Id]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = ANY($1::uuid[])', [
      [USER_A, USER_B, USER_C, USER_D, USER_F, USER_G, USER_H, USER_J, USER_K, USER_R],
    ]);
    setAuthVerifier(null);
    await pool.end();
  });

  it('(a) migration 012 aplica 2x, cria history + colunas e liga o RLS', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '012_bolao_cadastro.sql'),
      'utf8',
    );
    await applySqlWithRetry(pool, sql);
    await applySqlWithRetry(pool, sql);
    const tables = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'bolao_points_history'`,
    );
    expect(Number(tables.rows[0].n)).toBe(1);
    const cols = await queryWithDeadlockRetry<{ column_name: string }>(pool,
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users'
          AND column_name IN ('name', 'phone', 'age_confirmed', 'age_confirmed_at')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual([
      'age_confirmed', 'age_confirmed_at', 'name', 'phone',
    ]);
    // RLS habilitado nas 7 tabelas (pg_class.relrowsecurity).
    const rls = await queryWithDeadlockRetry<{ n: string }>(pool,
      `SELECT COUNT(*) AS n FROM pg_class
        WHERE relname IN ('users', 'bolao_editions', 'bolao_matches',
                          'bolao_match_players', 'bolao_predictions',
                          'bolao_scoring', 'bolao_points_history')
          AND relrowsecurity`,
    );
    expect(Number(rls.rows[0].n)).toBe(7);
    // Policies criadas (ao menos uma por tabela).
    const policies = await queryWithDeadlockRetry<{ tablename: string; n: string }>(pool,
      `SELECT tablename, COUNT(*) AS n FROM pg_policies
        WHERE tablename IN ('users', 'bolao_editions', 'bolao_matches',
                            'bolao_match_players', 'bolao_predictions',
                            'bolao_scoring', 'bolao_points_history')
        GROUP BY tablename`,
    );
    expect(policies.rows.length).toBe(7);
  });

  it('(b) profile cria o usuário com id=sub e GET /bolao/me devolve o perfil', async () => {
    const before = await queryWithDeadlockRetry(pool, 'SELECT id FROM users WHERE id = $1', [USER_G]);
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
    await queryWithDeadlockRetry(pool, 'INSERT INTO users (id, email) VALUES ($1, $2)', [
      otherId, 'colisao@exemplo.local',
    ]);
    try {
      const res = await app.inject({
        method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-colisao'),
        payload: profilePayload('Outro Nome', '(21) 99999-0003'),
      });
      expect(res.statusCode).toBe(409);
      // Nenhum usuário com id=sub foi criado pelo 409.
      const mine = await queryWithDeadlockRetry(pool, 'SELECT id FROM users WHERE id = $1', [USER_H]);
      expect(mine.rows.length).toBe(0);
    } finally {
      await queryWithDeadlockRetry(pool, 'DELETE FROM users WHERE id = $1', [otherId]);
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
    await insertScoring(predA, 10, 10, 0, 0);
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
    await queryWithDeadlockRetry(pool,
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

  it('(h) ranking: exige edition_id, empate total = mesma posição, e não expõe e-mail/telefone', async () => {
    // Massa (pontuação SEM artilheiro: exato 10, vencedor 3, máx. 10/jogo):
    // - Ana (D): jogo 1 = 10 (exato 10, vencedores 0)
    // - Zeca (A): jogo 1 = 10 (exato 10, vencedores 0)
    //   → empate em total e exatos: NOME NÃO DESEMPATA — Ana e Zeca
    //     ficam com a MESMA posição 1 (ex aequo, RANK()). A ordem de
    //     exibição entre elas é só o estabilizador (user_id ASC, UUIDs
    //     aleatórios) e não é pinada aqui.
    // - Beto (B): jogos 1–3 = 3 + 3 + 3 = 9 (exatos 0, vencedores 9)
    //   → terceiro, por total (posição 3: RANK() pula o 2).
    // - Celia (F): jogos 1–2 = 3 + 3 = 6 → quarta, por total.
    // - Rui (C): jogo 3 = 3 (vencedor) → último, por total.
    // Detalhe: com 10/3, fixar total + exatos determina os vencedores
    // (total = 10×exatos + 3×vencedores) — o passo "vencedores" do
    // desempate nunca desempataria sozinho; ele existe por fidelidade
    // à ordem D3 (ver docs/DECISOES.md, B1). O teste pina total →
    // exatos → vencedores e a posição compartilhada (1, 1) no empate
    // total Ana/Zeca — o nome não decide nada.
    await createProfile('token-usuario-d', 'Ana', '(21) 99999-0013');
    await createProfile('token-usuario-f', 'Celia', '(21) 99999-0014');
    // B5, achado nº 2: o ranking só soma pontos de jogo
    // 'finished' com placar — os 4 jogos usados aqui são marcados
    // como finalizados (2x1) antes de receber as linhas de
    // apuração; sem isso, o filtro os zeraria.
    await queryWithDeadlockRetry(pool,
      `UPDATE bolao_matches SET status = 'finished', home_score = 2, away_score = 1
        WHERE id = ANY($1::uuid[])`,
      [[matchIds[0], matchIds[1], matchIds[2], matchIds[3]]],
    );
    const predD = await insertPrediction(USER_D, matchIds[0]);
    await insertScoring(predD, 10, 10, 0, 0);
    const predA = await insertPrediction(USER_A, matchIds[0]);
    await insertScoring(predA, 10, 10, 0, 0);
    const predB1 = await insertPrediction(USER_B, matchIds[1]);
    const predB2 = await insertPrediction(USER_B, matchIds[2]);
    const predB3 = await insertPrediction(USER_B, matchIds[3]);
    await insertScoring(predB1, 3, 0, 3, 0);
    await insertScoring(predB2, 3, 0, 3, 0);
    await insertScoring(predB3, 3, 0, 3, 0);
    const predF1 = await insertPrediction(USER_F, matchIds[0]);
    const predF2 = await insertPrediction(USER_F, matchIds[1]);
    await insertScoring(predF1, 3, 0, 3, 0);
    await insertScoring(predF2, 3, 0, 3, 0);
    const predC = await insertPrediction(USER_C, matchIds[2]);
    await insertScoring(predC, 3, 0, 3, 0);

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
    // Empate total Ana/Zeca: MESMA posição 1 (ex aequo); RANK()
    // pula a posição 2 — Beto é 3º, Celia 4ª, Rui 5º.
    const positions = (body.ranking as Array<Record<string, any>>).map((r) => r.position);
    expect(positions).toEqual([1, 1, 3, 4, 5]);
    // Os dois 1ºs são Ana e Zeca — em qualquer ordem de exibição
    // (o nome não decide nada; a ordem entre empatados não é pinada).
    const firstPlace = (body.ranking as Array<Record<string, any>>)
      .filter((r) => r.position === 1)
      .map((r) => r.display_name)
      .sort();
    expect(firstPlace).toEqual(['Ana', 'Zeca']);
    const totals = (body.ranking as Array<Record<string, any>>).map((r) => r.points_total);
    expect(totals).toEqual([10, 10, 9, 6, 3]);
    // Nada de e-mail/telefone em nenhuma linha.
    const raw = JSON.stringify(body.ranking);
    expect(raw).not.toContain('@exemplo.local');
    expect(raw).not.toContain('99999');
    for (const row of body.ranking as Array<Record<string, any>>) {
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('phone');
      expect(row).not.toHaveProperty('user_id');
      // Retirada do autor do gol: o ranking não devolve mais o
      // componente de artilheiro.
      expect(row).not.toHaveProperty('points_scorer');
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

  it('(j) nome com 121 caracteres → 400; com 120 → 200 (limite da PR #29)', async () => {
    const tooLong = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: profilePayload('Z'.repeat(121), '(21) 99999-0001'),
    });
    expect(tooLong.statusCode).toBe(400);
    const atLimit = await app.inject({
      method: 'POST', url: '/bolao/profile', headers: authHeaders('token-usuario-g'),
      payload: profilePayload('Z'.repeat(120), '(21) 99999-0001'),
    });
    expect(atLimit.statusCode).toBe(200);
    expect((atLimit.json() as Record<string, any>).profile.name).toBe('Z'.repeat(120));
  });

  it('(k) upsert sem e-mail no JWT preserva o e-mail existente', async () => {
    const created = await createProfile('token-usuario-j', 'Jota', '(21) 99999-0015');
    expect(created.profile.email).toBe('usuario-j@exemplo.local');
    // O JWT passa a vir sem e-mail (provedor sem e-mail verificado):
    // o upsert NÃO pode apagar o e-mail já cadastrado.
    const saved = TOKENS['token-usuario-j'];
    try {
      TOKENS['token-usuario-j'] = { id: USER_J, email: null };
      const updated = await createProfile('token-usuario-j', 'Jota Atualizado', '(21) 99999-0016');
      expect(updated.profile.email).toBe('usuario-j@exemplo.local');
      expect(updated.profile.name).toBe('Jota Atualizado');
      const me = await app.inject({
        method: 'GET', url: '/bolao/me', headers: authHeaders('token-usuario-j'),
      });
      expect((me.json() as Record<string, any>).profile.email).toBe('usuario-j@exemplo.local');
    } finally {
      TOKENS['token-usuario-j'] = saved;
    }
  });

  it('(l) corrida 409: unique violation no INSERT responde 409, não 500', async () => {
    // Simulação determinística da corrida: o pré-cheque de e-mail
    // não encontra colisão (nenhuma linha com esse e-mail), mas o
    // INSERT levanta 23505 — como aconteceria se outro POST
    // inserisse o mesmo e-mail entre o SELECT e o INSERT. O trigger
    // só dispara para o e-mail marcador deste teste.
    await queryWithDeadlockRetry(pool, `
      CREATE OR REPLACE FUNCTION bolao_b1_test_race_23505() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.email = 'corrida-409@exemplo.local' THEN
          RAISE EXCEPTION 'duplicate key value violates unique constraint "users_email_key"'
            USING ERRCODE = '23505';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await queryWithDeadlockRetry(pool, `
      CREATE TRIGGER bolao_b1_test_race_23505_trg
        BEFORE INSERT ON users FOR EACH ROW
        EXECUTE FUNCTION bolao_b1_test_race_23505()`);
    try {
      const res = await app.inject({
        method: 'POST', url: '/bolao/profile', headers: authHeaders('token-corrida'),
        payload: profilePayload('Corredor', '(21) 99999-0017'),
      });
      expect(res.statusCode).toBe(409);
      expect((res.json() as Record<string, any>).error).toBe('email ja cadastrado em outra conta');
      // Nenhum usuário com id=sub foi criado pelo 409.
      const mine = await queryWithDeadlockRetry(pool, 'SELECT id FROM users WHERE id = $1', [USER_K]);
      expect(mine.rows.length).toBe(0);
    } finally {
      await queryWithDeadlockRetry(pool, 'DROP TRIGGER IF EXISTS bolao_b1_test_race_23505_trg ON users');
      await queryWithDeadlockRetry(pool, 'DROP FUNCTION IF EXISTS bolao_b1_test_race_23505()');
    }
  });

  it('(m) migration 012 reaplicada 2x: CHECKs na tabela certa + limite de 120 no banco', async () => {
    const sql = readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '012_bolao_cadastro.sql'),
      'utf8',
    );
    await applySqlWithRetry(pool, sql);
    await applySqlWithRetry(pool, sql);
    // Os CHECKs existem e estão ligados à tabela users (conrelid),
    // não a outra tabela qualquer com constraint homônima.
    const checks = await queryWithDeadlockRetry<{ conname: string; relname: string }>(pool,
      `SELECT c.conname, t.relname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.conname IN ('users_age_confirmed_chk', 'users_name_length_chk')`,
    );
    expect(checks.rows.map((r) => [r.conname, r.relname]).sort()).toEqual([
      ['users_age_confirmed_chk', 'users'],
      ['users_name_length_chk', 'users'],
    ]);
    // O CHECK de 120 caracteres barra escrita direta no banco.
    await expect(
      queryWithDeadlockRetry(pool, 'INSERT INTO users (id, email, name) VALUES ($1, $2, $3)', [
        randomUUID(), 'nome-longo@exemplo.local', 'Z'.repeat(121),
      ]),
    ).rejects.toThrow(/users_name_length_chk|check constraint/i);
  });

  it('(n) token revogado é rejeitado imediatamente (sem cache de verificação)', async () => {
    // O stub aceita o token na 1ª chamada e o revoga na 2ª. Com o
    // cache de 60 s (versão anterior), a 2ª requisição seria 200;
    // sem cache, a verificação roda de novo e a 2ª é 401.
    let calls = 0;
    try {
      setAuthVerifier(async (token) => {
        if (token !== 'token-revogavel') return TOKENS[token] ?? null;
        calls += 1;
        return calls === 1 ? { id: USER_R, email: 'revogavel@exemplo.local' } : null;
      });
      const first = await app.inject({
        method: 'POST', url: '/bolao/profile', headers: authHeaders('token-revogavel'),
        payload: profilePayload('Revogavel', '(21) 99999-0018'),
      });
      expect(first.statusCode).toBe(200);
      expect(calls).toBe(1);
      const second = await app.inject({
        method: 'POST', url: '/bolao/profile', headers: authHeaders('token-revogavel'),
        payload: profilePayload('Revogavel', '(21) 99999-0018'),
      });
      expect(second.statusCode).toBe(401);
      expect(calls).toBe(2);
    } finally {
      setAuthVerifier(tokenStub);
    }
  });
});
