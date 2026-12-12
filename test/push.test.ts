// push.test.ts — notificações Web Push (migration 017, src/push.ts).
//
// Autorização de Marlon (2026-12-11): "Mercado da bola é a
// notificação prioritária, informações pré jogos também".
//
// O que é pinado aqui:
//   (a) validação do PushSubscriptionJSON (endpoint https, chaves);
//   (b) mapeamento de categorias: mercado-da-bola sempre; jogo só
//       com sinal de pré-jogo; pós-jogo e outras categorias nunca;
//   (c) payload: título com a categoria, corpo com a chamada real,
//       URL ?artigo=<id>, ícone estável, tag = cluster;
//   (d) sem VAPID no ambiente: disparo desligado, nada reivindicado;
//   (e) integração com Postgres real + sender mockado (nenhum push
//       real): assinar/atualizar/cancelar, seleção de candidatos
//       (categoria, corte de relevância, frescor), dedup por
//       cluster, teto por aparelho, remoção de assinatura morta
//       (410) e segunda rodada sem reenviar.
//
// O bloco de banco segue o padrão dos demais testes de integração:
// se o Postgres não estiver acessível, é pulado com aviso.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import {
  buildPushPayload,
  deletePushSubscription,
  dispatchPushNotifications,
  isPreMatchArticle,
  isPriorityArticle,
  loadPushConfig,
  upsertPushSubscription,
  validatePushSubscription,
  type PushConfig,
  type PushSender,
} from '../src/push.js';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

// Chaves de exemplo no formato real (base64url), geradas para o teste
// — não são chaves de nenhum aparelho nem do servidor.
const P256DH = 'B' + 'A'.repeat(86);
const AUTH = 'A'.repeat(22);

describe('validatePushSubscription', () => {
  it('(a) aceita o PushSubscriptionJSON do navegador', () => {
    const parsed = validatePushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
      expirationTime: null,
      keys: { p256dh: P256DH, auth: AUTH },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.endpoint).toContain('fcm.googleapis.com');
      expect(parsed.value.p256dh).toBe(P256DH);
    }
  });

  it('(a2) recusa endpoint http, sem chaves e chave fora do formato', () => {
    expect(
      validatePushSubscription({
        endpoint: 'http://exemplo.com/push',
        keys: { p256dh: P256DH, auth: AUTH },
      }).ok,
    ).toBe(false);
    expect(validatePushSubscription({ endpoint: 'https://exemplo.com/push' }).ok).toBe(false);
    expect(
      validatePushSubscription({
        endpoint: 'https://exemplo.com/push',
        keys: { p256dh: 'curta', auth: AUTH },
      }).ok,
    ).toBe(false);
    expect(validatePushSubscription(null).ok).toBe(false);
  });
});

describe('mapeamento de categorias prioritárias', () => {
  it('(b) mercado da bola sempre notifica', () => {
    expect(isPriorityArticle('mercado-da-bola', 'Vasco avança por reforço', '')).toBe(true);
  });

  it('(b2) jogo só com sinal de pré-jogo; pós-jogo não notifica', () => {
    expect(isPriorityArticle('jogo', 'Escalação provável do Vasco para domingo', '')).toBe(true);
    expect(isPriorityArticle('jogo', 'Vasco tem desfalque confirmado', 'arbitragem definida')).toBe(true);
    expect(isPriorityArticle('jogo', 'Vasco vence por 2 a 0 e sobe na tabela', 'placar final')).toBe(false);
    expect(isPreMatchArticle('Ingressos esgotados para o clássico', '')).toBe(true);
  });

  it('(b3) outras categorias nunca notificam', () => {
    expect(isPriorityArticle('bastidores', 'Treino fechado no CT', '')).toBe(false);
    expect(isPriorityArticle('saf', 'Escalação da diretoria', '')).toBe(false);
    expect(isPriorityArticle('outros', 'Mercado da bola agitado', '')).toBe(false);
  });
});

describe('payload e configuração', () => {
  it('(c) payload: categoria no título, chamada no corpo, URL do detalhe', () => {
    const payload = buildPushPayload(
      {
        clusterId: 'cluster-1',
        articleId: 'artigo-1',
        title: 'Vasco avança por Kaio César',
        excerpt: '',
        category: 'mercado-da-bola',
        sourceName: 'X',
        relevance: 80,
      },
      'https://vasco365.vercel.app',
    );
    expect(payload.title).toBe('Vasco365 — Mercado da bola');
    expect(payload.body).toBe('Vasco avança por Kaio César');
    expect(payload.url).toBe('https://vasco365.vercel.app/?artigo=artigo-1');
    expect(payload.icon).toBe('https://vasco365.vercel.app/icon.svg');
    expect(payload.tag).toBe('cluster-1');
    expect(payload.data.source).toBe('X');
  });

  it('(d) sem VAPID no ambiente, vapid é null (desligado gracioso)', () => {
    expect(loadPushConfig({}).vapid).toBeNull();
    // Base padrão dos links/ícone da notificação: domínio oficial atual.
    expect(loadPushConfig({}).appUrl).toBe('https://vasco365.vercel.app');
    expect(loadPushConfig({ VAPID_PUBLIC_KEY: 'pub' }).vapid).toBeNull();
    const cfg = loadPushConfig({
      VAPID_PUBLIC_KEY: 'pub',
      VAPID_PRIVATE_KEY: 'priv',
      VAPID_SUBJECT: 'mailto:contato@exemplo.com',
    });
    expect(cfg.vapid?.publicKey).toBe('pub');
    expect(cfg.maxPerHour).toBe(3);
    expect(cfg.maxPerRun).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Integração com Postgres real (sender mockado — nenhum push real).
// ---------------------------------------------------------------------------

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`push.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();

async function applyMigrations(pool: pg.Pool): Promise<void> {
  // Mesmo padrão dos demais testes de integração: migrations
  // idempotentes em ordem, com retry nas corridas de DDL conhecidas
  // (arquivos de teste aplicando as mesmas migrations em paralelo).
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

const MARK = `push-test-${randomUUID().slice(0, 8)}`;
const FAKE_CONFIG: PushConfig = {
  vapid: { publicKey: 'pub-teste', privateKey: 'priv-teste', subject: 'mailto:teste@exemplo.com' },
  appUrl: 'https://vasco365.vercel.app',
  maxPerHour: 3,
  maxPerRun: 3,
};

describe.skipIf(!dbAvailable)('push — integração com Postgres (sender mockado)', () => {
  let pool: pg.Pool;
  let sourceId: string;
  const clusterIds: string[] = [];
  const endpoints: string[] = [];

  async function makeArticle(opts: {
    title: string;
    category: string;
    relevance: number;
    clusterId?: string;
    fetchedHoursAgo?: number;
  }): Promise<{ articleId: string; clusterId: string }> {
    const clusterId = opts.clusterId ?? randomUUID();
    if (!opts.clusterId) {
      clusterIds.push(clusterId);
      await queryWithDeadlockRetry(pool, 'INSERT INTO clusters (id, title) VALUES ($1, $2)', [
        clusterId,
        opts.title,
      ]);
    }
    const articleId = randomUUID();
    await queryWithDeadlockRetry(pool,
      `INSERT INTO articles (id, source_id, url, url_hash, title, excerpt,
                             published_at, fetched_at, title_norm, raw)
       VALUES ($1, $2, $3, $4, $5, '', now(), now() - make_interval(hours => $6), $7, '{}'::jsonb)`,
      [
        articleId,
        sourceId,
        `https://exemplo.local/${MARK}/${articleId}`,
        `${MARK}-${articleId}`.padEnd(64, '0').slice(0, 64),
        opts.title,
        opts.fetchedHoursAgo ?? 0,
        opts.title.toLowerCase(),
      ],
    );
    await queryWithDeadlockRetry(pool, 'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1, $2)', [
      articleId,
      clusterId,
    ]);
    await queryWithDeadlockRetry(pool,
      `INSERT INTO article_scores (article_id, relevance_score, relevance_method,
                                   primary_category, content_hash)
       VALUES ($1, $2, 'rules', $3, $4)`,
      [articleId, opts.relevance, opts.category, 'a'.repeat(64)],
    );
    return { articleId, clusterId };
  }

  async function makeSubscription(name: string): Promise<string> {
    const endpoint = `https://push.exemplo.local/${MARK}/${name}`;
    endpoints.push(endpoint);
    const { id } = await upsertPushSubscription(pool, {
      endpoint,
      p256dh: P256DH,
      auth: AUTH,
      userAgent: 'push-test',
    });
    return id;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
    await applyMigrations(pool);
    const { rows } = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ($1, 'Push Test', 'rss', 'https://exemplo.local/feed', 'https://exemplo.local/', false)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [`${MARK}-source`],
    );
    sourceId = rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    await queryWithDeadlockRetry(pool, 'DELETE FROM push_subscriptions WHERE endpoint LIKE $1', [
      `https://push.exemplo.local/${MARK}/%`,
    ]);
    if (clusterIds.length > 0) {
      await queryWithDeadlockRetry(pool, 'DELETE FROM push_notifications WHERE cluster_id = ANY($1)', [clusterIds]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE source_id = $1', [sourceId]);
      await queryWithDeadlockRetry(pool, 'DELETE FROM clusters WHERE id = ANY($1)', [clusterIds]);
    }
    await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE id = $1', [sourceId]);
    await pool.end();
  });

  it('(e) assinar, atualizar e cancelar (upsert pelo endpoint)', async () => {
    const endpoint = `https://push.exemplo.local/${MARK}/aparelho-e`;
    endpoints.push(endpoint);
    const first = await upsertPushSubscription(pool, {
      endpoint,
      p256dh: P256DH,
      auth: AUTH,
      userAgent: null,
    });
    expect(first.created).toBe(true);
    const again = await upsertPushSubscription(pool, {
      endpoint,
      p256dh: P256DH,
      auth: AUTH,
      userAgent: 'novo-ua',
    });
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);
    expect(await deletePushSubscription(pool, endpoint)).toBe(true);
    expect(await deletePushSubscription(pool, endpoint)).toBe(false);
  });

  it('(f) disparo: seleção, dedup por cluster, teto e assinatura morta', async () => {
    // Candidatos e não-candidatos.
    const mercado = await makeArticle({
      title: 'Vasco avança por reforço no mercado',
      category: 'mercado-da-bola',
      relevance: 80,
    });
    // Mesma notícia, outra fonte, MESMO cluster: não pode avisar 2x.
    await makeArticle({
      title: 'Vasco avança por reforço, diz portal',
      category: 'mercado-da-bola',
      relevance: 70,
      clusterId: mercado.clusterId,
    });
    const preJogo = await makeArticle({
      title: 'Escalação provável do Vasco para o clássico',
      category: 'jogo',
      relevance: 75,
    });
    await makeArticle({
      title: 'Vasco vence por 2 a 0',
      category: 'jogo',
      relevance: 90,
    });
    await makeArticle({
      title: 'Treino fechado no CT',
      category: 'bastidores',
      relevance: 90,
    });
    await makeArticle({
      title: 'Rumor de mercado sem relevância',
      category: 'mercado-da-bola',
      relevance: 40,
    });
    await makeArticle({
      title: 'Mercado antigo coletado há horas',
      category: 'mercado-da-bola',
      relevance: 85,
      fetchedHoursAgo: 3,
    });

    const okId = await makeSubscription('ok');
    const deadId = await makeSubscription('morta');
    const cappedId = await makeSubscription('no-teto');
    // Aparelho no teto: 3 entregas na última hora.
    for (let i = 0; i < 3; i++) {
      await queryWithDeadlockRetry(pool,
        'INSERT INTO push_deliveries (subscription_id, cluster_id) VALUES ($1, $2)',
        [cappedId, randomUUID()],
      );
    }

    const calls: Array<{ endpoint: string; payload: string }> = [];
    const sender: PushSender = async (sub, payload) => {
      calls.push({ endpoint: sub.endpoint, payload });
      if (sub.endpoint.endsWith('/morta')) {
        throw Object.assign(new Error('gone'), { statusCode: 410 });
      }
      return { statusCode: 201 };
    };

    const stats = await dispatchPushNotifications(pool, { config: FAKE_CONFIG, sender });
    expect(stats.enabled).toBe(true);
    expect(stats.candidates).toBe(2);
    expect(stats.notifiedClusters).toBe(2);
    // Só o aparelho ok recebe (2 avisos); morta removida; teto pulado.
    expect(stats.sent).toBe(2);
    expect(stats.removedDead).toBe(1);
    expect(stats.skippedCap).toBe(2);
    const okCalls = calls.filter((c) => c.endpoint.endsWith('/ok'));
    expect(okCalls).toHaveLength(2);
    const titles = okCalls.map((c) => JSON.parse(c.payload).title as string).sort();
    expect(titles).toEqual(['Vasco365 — Mercado da bola', 'Vasco365 — Pré-jogo']);
    const mercadoPayload = JSON.parse(
      okCalls.find((c) => JSON.parse(c.payload).data.category === 'mercado-da-bola')!.payload,
    );
    expect(mercadoPayload.url).toBe(
      `https://vasco365.vercel.app/?artigo=${mercado.articleId}`,
    );
    expect(mercadoPayload.tag).toBe(mercado.clusterId);
    void preJogo;
    void okId;

    const { rows: dead } = await queryWithDeadlockRetry(pool, 'SELECT id FROM push_subscriptions WHERE id = $1', [
      deadId,
    ]);
    expect(dead).toHaveLength(0);

    // Segunda rodada: dedup por cluster — nada reenviado.
    const again = await dispatchPushNotifications(pool, { config: FAKE_CONFIG, sender });
    expect(again.candidates).toBe(0);
    expect(again.sent).toBe(0);
  });

  it('(g) sem VAPID: desligado, sender não é chamado e cluster não é queimado', async () => {
    const novo = await makeArticle({
      title: 'Vasco fecha contratação de atacante',
      category: 'mercado-da-bola',
      relevance: 88,
    });
    let called = 0;
    const sender: PushSender = async () => {
      called++;
      return { statusCode: 201 };
    };
    const off = await dispatchPushNotifications(pool, {
      config: { ...FAKE_CONFIG, vapid: null },
      sender,
    });
    expect(off.enabled).toBe(false);
    expect(called).toBe(0);
    const { rows } = await queryWithDeadlockRetry(pool,
      'SELECT cluster_id FROM push_notifications WHERE cluster_id = $1',
      [novo.clusterId],
    );
    expect(rows).toHaveLength(0);

    // Com VAPID, o mesmo cluster ainda avisa (não foi queimado).
    const on = await dispatchPushNotifications(pool, { config: FAKE_CONFIG, sender });
    expect(on.notifiedClusters).toBe(1);
    expect(on.sent).toBeGreaterThan(0);
  });
});
