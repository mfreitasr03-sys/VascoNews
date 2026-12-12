// mercado.test.ts — Radar do Mercado da Bola (migration 018,
// src/mercado.ts + rotas em src/server.ts).
//
// Autorização de Marlon (2026-12-11): curadoria MANUAL aprovada por
// ele — nada de extração automática publicando status de negociação.
//
// O que é pinado aqui:
//   (a) status × direção: chegando aceita sondado/negociando/
//       encaminhado/contratado; saindo troca contratado por vendido;
//       combinação inválida é recusada e não grava;
//   (b) validação do corpo da curadoria (obrigatórios, limites,
//       URLs só https, article_id UUID);
//   (c) leitura pública agrupada chegando/saindo, fechadas primeiro
//       e depois por atualização; inativa não aparece;
//   (d) escrita sem token / token errado recusada (401), com token
//       cria/edita/desativa; desativar some da leitura pública;
//   (d2) sem INGEST_TOKEN no ambiente, a curadoria responde 503;
//   (d3) article_id inexistente responde 400 e não grava;
//   (a5) edições simultâneas serializam (FOR UPDATE): só uma das
//       duas edições que juntas montariam combinação inválida grava.
//
// Jogadores dos testes são fictícios e marcados (prefixo
// "RadarTeste") — nenhum jogador real é inventado no seed; as linhas
// de teste são apagadas ao final. O bloco de banco segue o padrão
// dos demais testes de integração: sem Postgres, é pulado com aviso.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import {
  createMovimentacao,
  isClosedStatus,
  isValidStatusForDirection,
  listAdminMercado,
  listPublicMercado,
  setMovimentacaoActive,
  updateMovimentacao,
  validateMercadoInput,
  type MercadoDirection,
  type MercadoStatus,
} from '../src/mercado.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

describe('status × direção', () => {
  it('(a) chegando: sondado/negociando/encaminhado/contratado; vendido não', () => {
    for (const status of ['sondado', 'negociando', 'encaminhado', 'contratado'] as const) {
      expect(isValidStatusForDirection('chegando', status)).toBe(true);
    }
    expect(isValidStatusForDirection('chegando', 'vendido')).toBe(false);
  });

  it('(a2) saindo: sondado/negociando/encaminhado/vendido; contratado não', () => {
    for (const status of ['sondado', 'negociando', 'encaminhado', 'vendido'] as const) {
      expect(isValidStatusForDirection('saindo', status)).toBe(true);
    }
    expect(isValidStatusForDirection('saindo', 'contratado')).toBe(false);
  });

  it('(a3) fechados são contratado e vendido', () => {
    expect(isClosedStatus('contratado')).toBe(true);
    expect(isClosedStatus('vendido')).toBe(true);
    for (const status of ['sondado', 'negociando', 'encaminhado'] as const) {
      expect(isClosedStatus(status)).toBe(false);
    }
  });
});

describe('validateMercadoInput', () => {
  const base = {
    player_name: 'RadarTeste Um',
    direction: 'chegando',
    status: 'negociando',
  };

  it('(b) aceita criação mínima e aplica padrões', () => {
    const parsed = validateMercadoInput(base, { partial: false });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.position).toBeNull();
      expect(parsed.value.sort_order).toBe(0);
      expect(parsed.value.featured).toBe(false);
      expect(parsed.value.active).toBe(true);
    }
  });

  it('(b2) recusa combinação status × direção inválida na criação', () => {
    expect(
      validateMercadoInput({ ...base, status: 'vendido' }, { partial: false }).ok,
    ).toBe(false);
    expect(
      validateMercadoInput(
        { player_name: 'RadarTeste Dois', direction: 'saindo', status: 'contratado' },
        { partial: false },
      ).ok,
    ).toBe(false);
  });

  it('(b3) recusa obrigatórios ausentes e valores fora do formato', () => {
    expect(validateMercadoInput({ direction: 'chegando', status: 'sondado' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, direction: 'ficando' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, status: 'fechado' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, note: 'x'.repeat(281) }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, photo_url: 'http://exemplo.com/foto.jpg' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, article_url: 'nao-e-url' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput({ ...base, article_id: 'abc' }, { partial: false }).ok).toBe(false);
    expect(validateMercadoInput(null, { partial: false }).ok).toBe(false);
  });

  it('(b4) edição parcial só traz os campos presentes', () => {
    const parsed = validateMercadoInput({ status: 'encaminhado' }, { partial: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual({ status: 'encaminhado' });
    expect(validateMercadoInput({}, { partial: true }).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Integração com Postgres real + rotas HTTP (app.inject).
// ---------------------------------------------------------------------------

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`mercado.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão dos demais testes de integração: migrations
  // idempotentes em ordem, com retry nas corridas de DDL conhecidas.
  const dir = path.resolve(process.cwd(), 'db', 'migrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    for (let attempt = 0; ; attempt++) {
      try {
        await queryWithDeadlockRetry(pool, sql);
        break;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if ((code === '40P01' || code === '23505') && attempt < 5) {
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  }
}

const MARK = `RadarTeste-${randomUUID().slice(0, 8)}`;
const ADMIN_TOKEN = 'token-de-teste-mercado';

describe.skipIf(!dbAvailable)('mercado — integração com Postgres e rotas', () => {
  let pool: pg.Pool;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;

  async function cleanup(): Promise<void> {
    await queryWithDeadlockRetry(pool, 'DELETE FROM mercado_movimentacoes WHERE player_name LIKE $1', [
      `${MARK}%`,
    ]);
  }

  async function make(
    name: string,
    direction: MercadoDirection,
    status: MercadoStatus,
    extra: Record<string, unknown> = {},
  ) {
    const parsed = validateMercadoInput(
      { player_name: `${MARK} ${name}`, direction, status, ...extra },
      { partial: false },
    );
    if (!parsed.ok) throw new Error(parsed.error);
    return createMovimentacao(pool, parsed.value);
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    await applyMigrations(pool);
    await cleanup();
    process.env.INGEST_TOKEN = ADMIN_TOKEN;
    app = (await import('../src/server.js')).default;
    await app.ready();
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  it('(c) leitura pública agrupa e ordena: fechadas primeiro, depois atualização', async () => {
    const negociando = await make('ChegandoNegociando', 'chegando', 'negociando');
    const contratado = await make('ChegandoContratado', 'chegando', 'contratado');
    const sondado = await make('ChegandoSondado', 'chegando', 'sondado');
    const vendido = await make('SaindoVendido', 'saindo', 'vendido');
    const saindoNegociando = await make('SaindoNegociando', 'saindo', 'negociando');

    // Atualização controlada: sondado mais recente que negociando.
    await queryWithDeadlockRetry(pool,
      `UPDATE mercado_movimentacoes SET updated_at = now() - interval '2 hours' WHERE id = $1`,
      [negociando.id],
    );
    await queryWithDeadlockRetry(pool,
      `UPDATE mercado_movimentacoes SET updated_at = now() - interval '1 hour' WHERE id = $1`,
      [sondado.id],
    );

    const grouped = await listPublicMercado(pool);
    const mine = (list: typeof grouped.chegando) =>
      list.filter((m) => m.player_name.startsWith(MARK)).map((m) => m.id);
    // Contratado (fechado) primeiro mesmo sendo o mais antigo dos três;
    // depois sondado (atualizado há 1h) antes de negociando (há 2h).
    expect(mine(grouped.chegando)).toEqual([contratado.id, sondado.id, negociando.id]);
    expect(mine(grouped.saindo)).toEqual([vendido.id, saindoNegociando.id]);
  });

  it('(c2) inativa some da leitura pública mas fica na lista da curadoria', async () => {
    const mov = await make('ParaDesativar', 'chegando', 'sondado');
    await setMovimentacaoActive(pool, mov.id, false);

    const grouped = await listPublicMercado(pool);
    expect(grouped.chegando.some((m) => m.id === mov.id)).toBe(false);

    const admin = await listAdminMercado(pool);
    const found = admin.find((m) => m.id === mov.id);
    expect(found?.active).toBe(false);

    await setMovimentacaoActive(pool, mov.id, true);
    const regrouped = await listPublicMercado(pool);
    expect(regrouped.chegando.some((m) => m.id === mov.id)).toBe(true);
  });

  it('(a4) edição com combinação inválida não grava; válida grava', async () => {
    const mov = await make('ParaEditar', 'saindo', 'negociando');

    const invalid = await updateMovimentacao(pool, mov.id, { status: 'contratado' });
    expect(invalid.ok).toBe(false);

    const invalidDirection = await updateMovimentacao(pool, mov.id, {
      direction: 'chegando',
      status: 'vendido',
    });
    expect(invalidDirection.ok).toBe(false);

    const admin = await listAdminMercado(pool);
    const unchanged = admin.find((m) => m.id === mov.id);
    expect(unchanged?.direction).toBe('saindo');
    expect(unchanged?.status).toBe('negociando');

    const valid = await updateMovimentacao(pool, mov.id, {
      status: 'vendido',
      note: 'fechado (teste)',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.movimentacao.status).toBe('vendido');
      expect(valid.movimentacao.note).toBe('fechado (teste)');
    }

    const missing = await updateMovimentacao(pool, randomUUID(), { status: 'sondado' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.notFound).toBe(true);
  });

  it('(d) escrita sem token ou com token errado é recusada; com token cria', async () => {
    const payload = {
      player_name: `${MARK} ViaHttp`,
      direction: 'chegando',
      status: 'sondado',
      position: 'meia',
    };

    const semToken = await app.inject({ method: 'POST', url: '/admin/mercado', payload });
    expect(semToken.statusCode).toBe(401);

    const tokenErrado = await app.inject({
      method: 'POST',
      url: '/admin/mercado',
      headers: { 'x-ingest-token': 'errado' },
      payload,
    });
    expect(tokenErrado.statusCode).toBe(401);

    const invalido = await app.inject({
      method: 'POST',
      url: '/admin/mercado',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { ...payload, status: 'vendido' },
    });
    expect(invalido.statusCode).toBe(400);

    const criado = await app.inject({
      method: 'POST',
      url: '/admin/mercado',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload,
    });
    expect(criado.statusCode).toBe(201);
    const { movimentacao } = criado.json();
    expect(movimentacao.player_name).toBe(payload.player_name);
    expect(movimentacao.active).toBe(true);

    // Leitura pública enxerga; desativar pela rota some com ela.
    const publico = await app.inject({ method: 'GET', url: '/mercado' });
    expect(publico.statusCode).toBe(200);
    const body = publico.json();
    expect(body.chegando.some((m: { id: string }) => m.id === movimentacao.id)).toBe(true);
    expect(Array.isArray(body.saindo)).toBe(true);

    const desativarSemToken = await app.inject({
      method: 'POST',
      url: `/admin/mercado/${movimentacao.id}/desativar`,
    });
    expect(desativarSemToken.statusCode).toBe(401);

    const desativado = await app.inject({
      method: 'POST',
      url: `/admin/mercado/${movimentacao.id}/desativar`,
      headers: { 'x-ingest-token': ADMIN_TOKEN },
    });
    expect(desativado.statusCode).toBe(200);
    expect(desativado.json().movimentacao.active).toBe(false);

    const publicoDepois = await app.inject({ method: 'GET', url: '/api/mercado' });
    expect(
      publicoDepois
        .json()
        .chegando.some((m: { id: string }) => m.id === movimentacao.id),
    ).toBe(false);
  });

  it('(d2) sem INGEST_TOKEN no ambiente, a curadoria responde 503', async () => {
    // requireAdminToken lê o ambiente a cada pedido: remover a env
    // desliga a escrita com 503 (mesmo apresentando um token), sem
    // derrubar a leitura pública. A env é restaurada no finally —
    // outros arquivos de teste compartilham o processo/banco.
    const prev = process.env.INGEST_TOKEN;
    delete process.env.INGEST_TOKEN;
    try {
      const escrita = await app.inject({
        method: 'POST',
        url: '/admin/mercado',
        headers: { 'x-ingest-token': ADMIN_TOKEN },
        payload: {
          player_name: `${MARK} SemTokenConfigurado`,
          direction: 'chegando',
          status: 'sondado',
        },
      });
      expect(escrita.statusCode).toBe(503);

      const listaAdmin = await app.inject({
        method: 'GET',
        url: '/admin/mercado',
        headers: { 'x-ingest-token': ADMIN_TOKEN },
      });
      expect(listaAdmin.statusCode).toBe(503);

      const publico = await app.inject({ method: 'GET', url: '/mercado' });
      expect(publico.statusCode).toBe(200);
    } finally {
      if (prev === undefined) delete process.env.INGEST_TOKEN;
      else process.env.INGEST_TOKEN = prev;
    }

    // Nada foi gravado durante o 503.
    const admin = await listAdminMercado(pool);
    expect(admin.some((m) => m.player_name === `${MARK} SemTokenConfigurado`)).toBe(false);
  });

  it('(d3) article_id inexistente responde 400 e não grava', async () => {
    const criado = await app.inject({
      method: 'POST',
      url: '/admin/mercado',
      headers: { 'x-ingest-token': ADMIN_TOKEN },
      payload: {
        player_name: `${MARK} ArtigoInexistente`,
        direction: 'chegando',
        status: 'sondado',
        article_id: randomUUID(),
      },
    });
    expect(criado.statusCode).toBe(400);
    expect(criado.json().error).toMatch(/article_id/);

    const admin = await listAdminMercado(pool);
    expect(admin.some((m) => m.player_name === `${MARK} ArtigoInexistente`)).toBe(false);

    // Na edição também: 400 e a linha fica como estava.
    const mov = await make('EditarArtigoInexistente', 'chegando', 'negociando');
    const editado = await app.inject({
      method: 'POST',
      url: `/admin/mercado/${mov.id}`,
      headers: { 'x-ingest-token': ADMIN_TOKEN },
      payload: { article_id: randomUUID() },
    });
    expect(editado.statusCode).toBe(400);

    const depois = (await listAdminMercado(pool)).find((m) => m.id === mov.id);
    expect(depois?.article_id).toBeNull();
    expect(depois?.status).toBe('negociando');
  });

  it('(a5) edições simultâneas serializam: só uma grava, combinação final válida', async () => {
    // Cada edição é válida contra o estado inicial (chegando/
    // negociando), mas as duas juntas montariam saindo+contratado
    // (inválido). Com a trava de linha (FOR UPDATE), a segunda relê
    // o estado já editado e é recusada pela validação — exatamente
    // uma grava, a outra recebe ok:false, e o estado final é uma
    // combinação válida (nunca um erro de CHECK vazando).
    const mov = await make('Concorrencia', 'chegando', 'negociando');

    const [a, b] = await Promise.all([
      updateMovimentacao(pool, mov.id, { direction: 'saindo' }),
      updateMovimentacao(pool, mov.id, { status: 'contratado' }),
    ]);

    const oks = [a, b].filter((r) => r.ok);
    const recusadas = [a, b].filter((r) => !r.ok);
    expect(oks).toHaveLength(1);
    expect(recusadas).toHaveLength(1);

    const final = (await listAdminMercado(pool)).find((m) => m.id === mov.id);
    expect(final).toBeDefined();
    expect(isValidStatusForDirection(final!.direction, final!.status)).toBe(true);
    // O estado final é exatamente o de uma das duas edições.
    expect(
      (final!.direction === 'saindo' && final!.status === 'negociando') ||
        (final!.direction === 'chegando' && final!.status === 'contratado'),
    ).toBe(true);
  });
});
