// categories-items.test.ts — PR categorias-e-imagens.
//
// O que é pinado aqui (títulos REAIS, nada inventado):
//   (i) desempenho de jogador do elenco -> Jogo; mercado continua mercado
//       (a guarda é a palavra-chave de mercado: "Jogadas de Igor Formiga,
//       cogitado no Vasco" continua mercado mesmo com nome do elenco);
//   (ii) o classificador nunca emite `geral` (varredura nos 90 títulos
//       reais de data/eval-60.jsonl + data/eval-30-novos.jsonl);
//   (iii) a migration 005 reatribui vínculos de `geral` para `outros`
//       sem apagar artigos, remove a linha `geral` e renomeia o display
//       de mercado-da-bola para "Mercado" (slug mantido).
// Os testes de banco usam o Postgres local real e são pulados com aviso
// se ele não estiver acessível (mesmo padrão dos demais testes de DB).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { queryWithDeadlockRetry } from '../src/db-retry.js';
import { safeConnectionErrorDetail } from './global-setup.js';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { classifyCategories } from '../src/intelligence/categories.js';

const fullCfg = loadIntelligenceConfig();
const cfg = fullCfg.categories;
const squad = fullCfg.squad.squad;

function classify(title: string, excerpt = '', relevant = true) {
  return classifyCategories(title, excerpt, relevant, cfg, squad);
}

describe('desempenho de jogador do elenco -> Jogo (exemplos reais)', () => {
  it('Puma Rodríguez, melhor temporada da carreira: Jogo, não Outros', () => {
    // Título real do feed de produção pós-PR #6 (relevância 100, caía em Outros).
    const r = classify('Puma Rodríguez melhor temporada da carreira e consegue feito no Vasco');
    expect(r.primary).toBe('jogo');
  });

  it('Breno Sales, nova proposta do Arsenal: continua Mercado', () => {
    // Título real (eval-30): 'proposta' é sinal de mercado e ganha.
    const r = classify('Breno Sales recebe nova proposta do Arsenal de quase R$ 100 milhões');
    expect(r.primary).toBe('mercado-da-bola');
  });

  it('Kaio Pantaleão, sondagem do Vasco: continua Mercado', () => {
    // Título real (eval-30). Kaio Pantaleão nem está no elenco.
    const r = classify('Vasco faz sondagem pelo zagueiro Kaio Pantaleão, do Botafogo');
    expect(r.primary).toBe('mercado-da-bola');
  });

  it('Igor Formiga, "Jogadas... cogitado": continua Mercado (guarda de mercado)', () => {
    // Título real (eval-60). Igor Formiga ESTÁ no elenco e 'jogadas' é
    // sinal de desempenho — mas 'cogitado' é mercado, e mercado ganha.
    const r = classify('Jogadas de Igor Formiga, cogitado no Vasco');
    expect(r.primary).toBe('mercado-da-bola');
  });

  it('Kaio Pantaleão, "Jogadas... cogitado": continua Mercado (não é do elenco)', () => {
    // Título real (eval-30). 'jogadas' é desempenho, mas Kaio Pantaleão
    // não está no elenco (é alvo de mercado) — sem nome do elenco, sem bônus.
    const r = classify('Jogadas de Kaio Pantaleão, cogitado no Vasco');
    expect(r.primary).toBe('mercado-da-bola');
  });

  it('melhor ataque histórico da Copa do Brasil: Jogo', () => {
    // Título real (eval-30, rotulado jogo): 'copa do brasil' já decide.
    const r = classify('Vasco tem o 3º melhor ataque histórico da Copa do Brasil');
    expect(r.primary).toBe('jogo');
  });

  it('números de Kaio César (alvo de mercado): NÃO vira Jogo', () => {
    // Título real (eval-30, rotulado mercado-da-bola). Kaio César é alvo
    // de mercado, não elenco — 'números' não dispara o bônus sozinho.
    const r = classify('Vale a pena? Veja os números de Kaio César pelo Corinthians');
    expect(r.primary).not.toBe('jogo');
  });

  it('elogio só no trecho não promove a Jogo (caso Robert Renan, eval-30)', () => {
    // Título real (eval-30, rotulado bastidores): o trecho diz "Destaque do
    // Vasco da Gama na temporada, Robert Renan mantém a forma física..." —
    // elogio genérico + boilerplate, não a notícia (treino nas férias).
    // A regra exige nome + sinal NO TÍTULO; aqui o sinal está só no trecho.
    const r = classify(
      'De férias, Robert Renan treina em clube de Brasília',
      'Destaque do Vasco da Gama na temporada, Robert Renan mantém a forma física durante suas férias no Sobradinho, de Brasília; veja.',
    );
    expect(r.primary).not.toBe('jogo');
  });

  it('artigo irrelevante com jogador + desempenho continua em Outros', () => {
    const r = classify(
      'Coutinho brilha em jogo beneficente na Espanha',
      'Meia marcou dois gols em partida festiva sem relação com o Vasco.',
      false,
    );
    expect(r.primary).toBe('outros');
  });
});

describe('ranking da CBF -> Jogo; ranking de dribles -> Mercado (exemplos reais)', () => {
  it('Ranking da CBF 2027 (eval-60, linha 20): Jogo, não Outros', () => {
    // Título + trecho reais do eval-60. Antes caía em Outros (nenhuma
    // palavra-chave casava); o rótulo do eval foi corrigido junto
    // (outros -> jogo — o ground truth estava errado, ver docs/DECISOES.md).
    const r = classify(
      'Ranking da CBF 2027: Flamengo lidera e Vasco entra no top 5; veja lista',
      'A Confederação Brasileira de Futebol (CBF) divulgou oficialmente nesta segunda-feira (7) o Ranking Nacional de Clubes de 2027, reunindo 246 equipes do futebol masculino. O Flamengo manteve a liderança isolada da classificação geral com 15.832 pontos acumulados nas últimas…',
    );
    expect(r.primary).toBe('jogo');
  });

  it('Vasco subiu 17 posições no ranking da CBF: Jogo, não Base', () => {
    // Título + trecho reais do banco local. Antes caía em Base por
    // "competições de base" no trecho; a frase "ranking da cbf" decide.
    const r = classify(
      'Vasco subiu 17 posições no ranking da CBF em três anos',
      'Há alguns anos, o Vasco da Gama ficou de fora de competições de base por estar fora do Top-20 da CBF. O post Vasco subiu 17 posições no ranking da CBF em três anos apareceu primeiro em Vasco Notícias.',
    );
    expect(r.primary).toBe('jogo');
  });

  it('ranking de dribles de alvos do Vasco: Mercado, não Jogo', () => {
    // Título + trecho reais do banco local. "ranking" sozinho NÃO é
    // palavra-chave de Jogo (só as frases "ranking da cbf" e "ranking
    // nacional de clubes"); "alvos" é mercado. Antes desta PR caía em
    // Outros — a distinção ranking da CBF vs ranking de alvos é o ponto.
    const r = classify(
      'Alvos do Vasco, Mosquera e Kaio César se destacam em ranking de dribles',
      'Colombiano do Bragantino lidera levantamento, enquanto Andrés Gómez e Kaio César também aparecem entre os destaques da estatística. O post Alvos do Vasco, Mosquera e Kaio César se destacam em ranking de dribles apareceu primeiro em Vasco Notícias.',
    );
    expect(r.primary).toBe('mercado-da-bola');
  });

  it('Ranking Nacional do futebol feminino (sem Vasco): continua Outros', () => {
    // Título + trecho reais do banco local. Artigo irrelevante (relevância
    // 0, sem sinal do Vasco) — a regra de ouro manda para Outros antes de
    // qualquer palavra-chave; "ranking nacional de clubes" nem casa aqui
    // (é "ranking nacional do futebol feminino").
    const r = classify(
      'Com Corinthians líder, CBF divulga Ranking Nacional do futebol feminino',
      'A entidade divulgou o ranqueamento após o fim da temporada de 2026 nesta terça-feira (8/12)',
      false,
    );
    expect(r.primary).toBe('outros');
  });
});

describe('o classificador nunca emite `geral` (dados reais)', () => {
  it('nenhum dos 90 títulos rotulados vira `geral`', () => {
    const files = ['data/eval-60.jsonl', 'data/eval-30-novos.jsonl'];
    let n = 0;
    for (const f of files) {
      const rows = readFileSync(path.resolve(process.cwd(), f), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { title: string; excerpt: string; relevant: boolean });
      for (const r of rows) {
        const cats = classify(r.title, r.excerpt, r.relevant);
        expect(cats.primary).not.toBe('geral');
        expect(cats.secondary).not.toContain('geral');
        n++;
      }
    }
    expect(n).toBe(90);
  });
});

// --- migration 005 contra Postgres real -------------------------------------

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://vasco:CHANGE_ME@localhost:5432/vasco_news';

async function probe(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await queryWithDeadlockRetry(pool, 'SELECT 1');
    return true;
  } catch (err) {
    console.warn(`categories-items.test: Postgres indisponivel (${safeConnectionErrorDetail(err)}); testes de DB pulados`);
    return false;
  } finally {
    await pool.end();
  }
}

const dbAvailable = await probe();
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'db', 'migrations');

function readMigration(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8');
}

describe.skipIf(!dbAvailable)('migration 005 (Postgres real)', () => {
  let pool: pg.Pool;
  const testSourceSlug = 'teste-categorias-items';
  const testArticleUrl = 'https://exemplo-teste.invalid/categorias-items-artigo';

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  });

  afterAll(async () => {
    // Limpeza: remove só o artigo/fonte de teste; as categorias ficam no
    // estado final desejado (7 slugs, sem `geral`, Mercado renomeado).
    await queryWithDeadlockRetry(pool, 'DELETE FROM articles WHERE url = $1', [testArticleUrl]);
    await queryWithDeadlockRetry(pool, 'DELETE FROM sources WHERE slug = $1', [testSourceSlug]);
    await pool.end();
  });

  it('reatribui `geral` -> `outros` sem apagar artigos; remove `geral`; renomeia Mercado', async () => {
    // Estado pré-migração: recria a linha `geral` (a 005 já pode ter rodado)
    // e um artigo com vínculo em `geral` E em `outros` (o caso do ON CONFLICT).
    await queryWithDeadlockRetry(pool,
      `INSERT INTO categories (slug, name) VALUES ('geral', 'Geral') ON CONFLICT (slug) DO NOTHING`,
    );
    const src = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO sources (slug, name, type, feed_url, site_url, active)
       VALUES ($1, $2, 'rss', 'https://exemplo-teste.invalid/feed/', 'https://exemplo-teste.invalid/', false)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`,
      [testSourceSlug, 'Fonte de teste (categorias-items)'],
    );
    const urlHash = createHash('sha256').update(testArticleUrl).digest('hex');
    const art = await queryWithDeadlockRetry<{ id: string }>(pool,
      `INSERT INTO articles (source_id, url, url_hash, title, excerpt, title_norm)
       VALUES ($1, $2, $3, 'Artigo de teste da migration 005', '', 'artigo de teste da migration 005')
       ON CONFLICT (url_hash) DO NOTHING RETURNING id`,
      [src.rows[0].id, testArticleUrl, urlHash],
    );
    const articleId =
      art.rows[0]?.id ??
      (await queryWithDeadlockRetry<{ id: string }>(pool, 'SELECT id FROM articles WHERE url = $1', [testArticleUrl])).rows[0].id;
    await queryWithDeadlockRetry(pool,
      `INSERT INTO article_categories (article_id, category_id)
       SELECT $1, id FROM categories WHERE slug IN ('geral', 'outros')
       ON CONFLICT DO NOTHING`,
      [articleId],
    );

    // Aplica a 005 duas vezes: a 2ª é no-op (idempotência).
    const sql005 = readMigration('005_categories_padrao.sql');
    await queryWithDeadlockRetry(pool, sql005);
    await queryWithDeadlockRetry(pool, sql005);

    const cats = await queryWithDeadlockRetry<{ slug: string; name: string }>(pool,
      'SELECT slug, name FROM categories ORDER BY slug',
    );
    expect(cats.rows.map((r) => r.slug)).toEqual([
      'base',
      'bastidores',
      'jogo',
      'mercado-da-bola',
      'outros',
      'saf',
      'torcida',
    ]);
    expect(cats.rows.find((r) => r.slug === 'mercado-da-bola')?.name).toBe('Mercado');

    const links = await queryWithDeadlockRetry<{ slug: string }>(pool,
      `SELECT c.slug FROM article_categories ac
        JOIN categories c ON c.id = ac.category_id
       WHERE ac.article_id = $1 ORDER BY c.slug`,
      [articleId],
    );
    expect(links.rows.map((r) => r.slug)).toEqual(['outros']);

    const artStillThere = await queryWithDeadlockRetry<{ n: string }>(pool,
      'SELECT COUNT(*) AS n FROM articles WHERE id = $1',
      [articleId],
    );
    expect(Number(artStillThere.rows[0].n)).toBe(1);
  });

  // Subprocesso real (npx + tsx + seed): sob carga paralela passa de
  // 5 s fácil — era o timeout intermitente deste teste. Timeout
  // explícito alinhado ao do execFileSync (60 s).
  it('seed não reintroduz `geral` (roda o seed de verdade)', { timeout: 90_000 }, async () => {
    // Auto-suficiente: aplica a 005 aqui (não depende do teste anterior).
    await queryWithDeadlockRetry(pool, readMigration('005_categories_padrao.sql'));
    execFileSync('npx', ['tsx', 'src/seed.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL },
      timeout: 60000,
      stdio: 'pipe',
    });
    const cats = await queryWithDeadlockRetry<{ slug: string }>(pool, 'SELECT slug FROM categories ORDER BY slug');
    expect(cats.rows.map((r) => r.slug)).toEqual([
      'base',
      'bastidores',
      'jogo',
      'mercado-da-bola',
      'outros',
      'saf',
      'torcida',
    ]);
  });
});
