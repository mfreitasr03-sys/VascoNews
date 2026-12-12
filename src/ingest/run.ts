// run.ts — orquestra uma rodada de ingestão de todas as fontes ativas.
//
// - RSS: checa robots.txt, busca o feed, normaliza, dedup por url_hash,
//   vincula ao cluster do mesmo fato (regra de clustering em
//   config/clustering.json: Jaccard >= 0,5 no título, ou nome próprio
//   compartilhado com Jaccard >= 0,25, janela de 72h), grava no Postgres.
// - YouTube: sem YOUTUBE_API_KEY ou sem channel_id, skip gracioso.
// - Concorrência: no máximo 3 fontes em paralelo.
// - --dry-run: não toca no banco; só busca + normaliza + dedup em memória e
//   grava a amostra em data/sample-articles.json (título, fonte, data, link).
//   É o modo usado para verificação sem Postgres local.
// - Log estruturado em JSON (uma linha por evento).

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import type pg from 'pg';
import { loadConfig, type SourceConfig } from '../config.js';
import { getPool, closePool } from '../db.js';
import { queryWithDeadlockRetry, READ_DEADLOCK_RETRY_OPTIONS } from '../db-retry.js';
import { checkFeedAllowed } from '../robots.js';
import { fetchRssFeed, type NormalizedArticle } from './rss.js';
import { fetchYoutubeChannel } from './youtube.js';
import {
  loadYoutubeChannels,
  type YoutubeChannel,
} from './youtube-channels.js';
import {
  fetchYoutubeChannelRss,
  isSameTitleWithinWindow,
  storeVideo,
} from './youtube-rss.js';
import { normalizeTitle, isDuplicateTitle } from './dedup.js';
import { applyFonteFilter, displayPrimarySource } from './fonte.js';
import { isArticleTakenDown } from './takedowns.js';
import { runRetention, retentionCutoff } from './retention.js';
import { sameFact } from '../intelligence/cluster.js';
import {
  loadIntelligenceConfig,
  type ClusteringConfig,
} from '../intelligence/config.js';

export interface IngestStats {
  source: string;
  type: string;
  fetched: number;
  inserted: number;
  duplicatesUrl: number;
  duplicatesTitle: number;
  clustered: number;
  // Artigos com published_at anterior ao corte de retenção: nem entram
  // no banco (a retenção os removeria na mesma rodada) — não contam
  // como inseridos. O contador `inserted` reflete só o que ficou.
  skippedTooOld: number;
  // Conteúdo com retirada ativa (política editorial): nem entra no
  // banco — a trava contra republicação automática do retirado.
  skippedTakedown?: number;
  // Netvasco com filtro de Fonte (migration 010): item descartado
  // porque o marcador "Fonte:" não casa com a allow-list da fonte
  // (ou não existe) — origem fora do recorte ou não comprovável.
  skippedFonte?: number;
  skipped: boolean;
  skipReason?: string;
  error?: string;
  durationMs: number;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

interface DbContext {
  pool: pg.Pool;
  categoryIds: Map<string, string>;
  sourceIds: Map<string, string>;
  // Corte de retenção (mesmo de runRetention): artigos com published_at
  // anterior a ele nem são inseridos — a retenção os removeria na mesma
  // rodada, e o `inserted` mentiria (observado: inserted 27, retenção
  // removeu 20 na mesma rodada). NULL nunca é cortado (a retenção
  // também não remove published_at NULL).
  retentionCutoff: Date;
  // Regra de clustering da ingestão (config/clustering.json) + nomes
  // próprios para a comparação por entidades (config/squad.json, via
  // loader — a MESMA lista que o clustering em lote usa). Antes, a
  // vinculação na ingestão usava só Jaccard >= 0,85 em 48h (dedup) e
  // ignorava nomes próprios: dois artigos do mesmo fato com Jaccard
  // baixo (ex.: 0,33 no par Robert Renan) viravam singletons separados
  // e só o `npm run cluster` os uniria — que não roda sozinho em
  // produção. O limiar de DEDUP (0,85, src/ingest/dedup.ts) NÃO mudou:
  // ele decide duplicata, não cluster.
  clustering: ClusteringConfig;
  persons: string[];
}

async function loadDbContext(pool: pg.Pool, retentionDays: number): Promise<DbContext> {
  const cats = await queryWithDeadlockRetry<{ id: string; slug: string }>(
    pool,
    'SELECT id, slug FROM categories',
    [],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  const srcs = await queryWithDeadlockRetry<{ id: string; slug: string }>(
    pool,
    'SELECT id, slug FROM sources',
    [],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  const intel = loadIntelligenceConfig();
  return {
    pool,
    categoryIds: new Map(cats.rows.map((r) => [r.slug, r.id])),
    sourceIds: new Map(srcs.rows.map((r) => [r.slug, r.id])),
    retentionCutoff: retentionCutoff(retentionDays),
    clustering: intel.clustering,
    persons: intel.relevance.signals.persons,
  };
}

/**
 * Primeiro artigo na janela que trata do MESMO FATO que o título novo,
 * pela regra de clustering (config/clustering.json): Jaccard do título
 * >= title_threshold, OU nomes próprios compartilhados com Jaccard >=
 * entity_title_threshold — sempre dentro de window_hours. É a mesma
 * regra do clustering em lote (src/intelligence/cluster.ts, sameFact);
 * a ingestão usava só o limiar de dedup (0,85, 48h) e ignorava nomes.
 */
async function findSimilarInWindow(
  pool: pg.Pool,
  title: string,
  publishedAt: Date | null,
  excludeUrlHash: string,
  clustering: ClusteringConfig,
  persons: string[],
): Promise<{ id: string; title: string; clusterId: string | null } | null> {
  // Leitura pura (autocommit): deadlock transitório repete a
  // consulta com tentativas curtas, como o ranking — sem retry, um
  // ciclo de locks com retenção/clustering derrubava a fonte.
  const { rows } = await queryWithDeadlockRetry<{
    id: string;
    title: string;
    published_at: Date | null;
    cluster_id: string | null;
  }>(
    pool,
    `SELECT a.id, a.title, a.published_at, ac.cluster_id
       FROM articles a
       LEFT JOIN article_clusters ac ON ac.article_id = a.id
      WHERE a.published_at >= now() - make_interval(hours => $2)
        AND a.url_hash <> $1
      ORDER BY a.published_at DESC
      LIMIT 500`,
    [excludeUrlHash, clustering.window_hours],
    READ_DEADLOCK_RETRY_OPTIONS,
  );
  const incoming = { id: '', title, excerpt: '', publishedAt, relevance: 0 };
  for (const row of rows) {
    const candidate = {
      id: row.id,
      title: row.title,
      excerpt: '',
      publishedAt: row.published_at ? new Date(row.published_at) : null,
      relevance: 0,
    };
    if (sameFact(incoming, candidate, clustering, persons)) {
      return { id: row.id, title: row.title, clusterId: row.cluster_id };
    }
  }
  return null;
}

export async function storeArticle(
  ctx: DbContext,
  source: SourceConfig,
  article: NormalizedArticle,
): Promise<{ status: 'inserted' | 'dup_url' | 'dup_title' | 'too_old' | 'taken_down'; clusterId?: string }> {
  const sourceId = ctx.sourceIds.get(source.slug);
  if (!sourceId) return { status: 'dup_url' };
  // Antes do corte de retenção: nem insere — a retenção removeria este
  // artigo na mesma rodada e o `inserted` contaria o que não ficou.
  // published_at NULL não é cortado (a retenção também não o remove).
  if (article.publishedAt && article.publishedAt < ctx.retentionCutoff) {
    return { status: 'too_old' };
  }
  // Guarda de duplicata por (fonte, título normalizado, published_at):
  // o mesmo post pode aparecer no feed com URLs diferentes quando o
  // site muda a categoria primária do post — o permalink do Vasco
  // Notícias é /%categoria%/%slug%/ e a categoria muda. Observado de
  // verdade em 2026-12-10: o post "Vasco avança por Kaio César e
  // discute empréstimo com o Al-Hilal" foi ingerido duas vezes
  // (39e6ac32 como /noticias/<slug>/ e 4c64513f como
  // /exclusivas/<slug>/, mesmo título, mesma fonte e mesmo
  // published_at 2026-12-09T12:26:19Z) — e o mesmo par se repetiu em
  // "Torcida do Vasco escolhe favorito para assumir a camisa 10 em
  // 2027" (3a3ac485 /noticias/, 0b03a733 /exclusivas/). A URL canônica
  // não colapsa o segmento de categoria (e nem deve: em geral, o
  // caminho faz parte da URL), então o url_hash difere e o
  // ON CONFLICT (url_hash) não dispara — e o caminho real não tinha
  // nenhuma guarda por título (só o dry-run checava isDuplicateTitle).
  // A tríplice exata identifica o mesmo post sem risco de falso
  // positivo: dois artigos distintos da mesma fonte, com título
  // normalizado idêntico, publicados no mesmo segundo, não existem
  // na prática. published_at NULL pula a guarda (não há instante
  // para comparar — fica só o url_hash). A similaridade de título
  // (0,85, dedup.ts) continua só no dry-run, de propósito: dois
  // artigos distintos com títulos quase idênticos não podem ser
  // descartados no caminho real. Corrida residual: duas rodadas
  // paralelas inserindo as duas variantes ao mesmo tempo passariam
  // pela guarda juntas (sem índice UNIQUE para arbitrar) — em
  // produção as rodadas são serializadas pelo lease de ingestão e,
  // dentro de uma rodada, os itens do mesmo feed são processados em
  // sequência, então a janela não existe no caminho normal.
  // Deadlock (40P01): os statements deste caminho são autocommit
  // um a um (sem transação explícita), então cada um repete sozinho
  // via queryWithDeadlockRetry — o statement abortado não gravou
  // nada parcial. Os inserts com FK (article_categories, clusters,
  // article_clusters) travam as linhas referenciadas e podem fechar
  // ciclo com a retenção/inteligência apagando/revinculando em
  // paralelo (observado no hook do fulltext, auditoria da PR #60).
  // 23505 continua propagando para o catch abaixo (duplicata).
  const titleNorm = normalizeTitle(article.title);
  if (article.publishedAt) {
    const { rows: samePost } = await queryWithDeadlockRetry<{ id: string }>(
      ctx.pool,
      `SELECT id FROM articles WHERE source_id = $1 AND title_norm = $2 AND published_at = $3 LIMIT 1`,
      [sourceId, titleNorm, article.publishedAt],
    );
    if (samePost.length > 0) return { status: 'dup_title' };
  }
  // Retirada ativa (política editorial): o conteúdo retirado NÃO é
  // (re)inserido. A trava é o WHERE NOT EXISTS do próprio INSERT —
  // sem round-trip extra no caminho feliz — e o rowCount 0 é
  // desambiguado depois (dup_url ou taken_down). Sem a trava, uma
  // rodada reimportaria o artigo retirado 10 min depois da retirada.
  let inserted;
  try {
    inserted = await queryWithDeadlockRetry<{ id: string }>(
      ctx.pool,
      `INSERT INTO articles
         (source_id, external_id, url, url_hash, title, excerpt,
          image_url, published_at, lang, title_norm, raw, original_author,
          primary_source, primary_source_raw, x_post_url, x_has_video)
       SELECT $1,$2,$3,$4::text,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16
        WHERE NOT EXISTS (
          SELECT 1 FROM content_takedowns t
           WHERE t.content_kind = 'article' AND t.content_ref = $4::text AND t.status = 'active'
        )
       ON CONFLICT (url_hash) DO NOTHING
       RETURNING id`,
      [
        sourceId,
        article.externalId,
        article.url,
        article.urlHash,
        article.title,
        article.excerpt,
        article.imageUrl,
        article.publishedAt,
        article.lang,
        titleNorm,
        JSON.stringify(article.raw),
        // Autor original do RSS (regra 1 da republicação integral,
        // art. 46, I, a); NULL quando não assinado — a exceção permite.
        article.author ?? null,
        // Fonte primária (só Netvasco, migration 010): chave do veículo
        // original + marcador "Fonte:" completo. NULL nas demais fontes.
        article.primarySource ?? null,
        article.primarySourceRaw ?? null,
        // Post original do X (só fonte primária "x", migration 016):
        // referência para o embed oficial — nunca o vídeo hospedado.
        article.xPostUrl ?? null,
        article.xHasVideo ?? false,
      ],
    );
  } catch (err) {
    // Corrida entre fontes paralelas com o mesmo artigo (ex.: os dois feeds
    // da ESPN trazem os mesmos links): o ON CONFLICT (url_hash) arbitra só o
    // índice url_hash; a inserção concorrente pode violar a UNIQUE(url)
    // (articles_url_key) antes do árbitro agir. 23505 aqui é duplicata, não
    // erro — a fonte não deve abortar a rodada por causa dela.
    // Observado de verdade em 2026-12-08: espn-futebol abortou com
    // `duplicate key value violates unique constraint "articles_url_key"`.
    if ((err as { code?: string })?.code === '23505') return { status: 'dup_url' };
    throw err;
  }
  if (inserted.rowCount === 0) {
    // Sem linha: duplicata OU retirada ativa — só a consulta decide.
    if (await isArticleTakenDown(ctx.pool, article.urlHash)) return { status: 'taken_down' };
    return { status: 'dup_url' };
  }
  const articleId = inserted.rows[0].id;

  // Categoria default da fonte via junção N-N article_categories.
  // `geral` não existe mais (PR categorias-e-imagens, migration 005):
  // o fallback é `outros`; a classificação depois substitui pela
  // categoria real (ver src/intelligence/run.ts).
  const categoryId = ctx.categoryIds.get(source.category) ?? ctx.categoryIds.get('outros') ?? null;
  if (categoryId) {
    await queryWithDeadlockRetry(
      ctx.pool,
      'INSERT INTO article_categories (article_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [articleId, categoryId],
    );
  }

  // Vínculo de cluster: mesmo fato pela regra de clustering
  // (config/clustering.json — título OU nome próprio compartilhado).
  const similar = await findSimilarInWindow(
    ctx.pool,
    article.title,
    article.publishedAt,
    article.urlHash,
    ctx.clustering,
    ctx.persons,
  );
  if (similar) {
    let clusterId = similar.clusterId;
    if (!clusterId) {
      const created = await queryWithDeadlockRetry<{ id: string }>(
        ctx.pool,
        `INSERT INTO clusters (representative_article_id, title) VALUES ($1,$2) RETURNING id`,
        [similar.id, similar.title],
      );
      clusterId = created.rows[0].id;
      await queryWithDeadlockRetry(
        ctx.pool,
        'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [similar.id, clusterId],
      );
    }
    await queryWithDeadlockRetry(
      ctx.pool,
      'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [articleId, clusterId],
    );
    return { status: 'inserted', clusterId };
  }
  // Sem artigo do mesmo fato: cluster de 1 (singleton). Todo artigo
  // pertence a um cluster, mesmo sozinho — antes, só artigos com par
  // similar (Jaccard >= 0,85) ganhavam cluster e o /feed ficava vazio
  // quando nenhum par atingia o limiar (observado em produção em
  // 2026-12-08: 284 artigos, 0 clusters). A visibilidade continua
  // decidida pelo corte de relevância no /feed
  // (config/relevance.json: feed_cutoff); o cluster sozinho não torna o
  // artigo visível. O limiar de DEDUP (0,85, src/ingest/dedup.ts) NÃO
  // mudou; o que mudou é a vinculação: ela segue config/clustering.json
  // (título >= 0,5, ou nome próprio compartilhado com título >= 0,25,
  // janela 72h) — antes era só o limiar de dedup (0,85, 48h).
  const clusterId = await createSingletonCluster(ctx.pool, articleId, article.title);
  return { status: 'inserted', clusterId };
}

/** Cria um cluster de 1 artigo (representante = o próprio artigo). */
export async function createSingletonCluster(
  pool: pg.Pool,
  articleId: string,
  title: string,
): Promise<string> {
  const created = await queryWithDeadlockRetry<{ id: string }>(
    pool,
    `INSERT INTO clusters (representative_article_id, title) VALUES ($1,$2) RETURNING id`,
    [articleId, title],
  );
  const clusterId = created.rows[0].id;
  await queryWithDeadlockRetry(
    pool,
    'INSERT INTO article_clusters (article_id, cluster_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [articleId, clusterId],
  );
  return clusterId;
}

/**
 * Cria clusters de 1 artigo em lote (PR E): 2 statements por lote de
 * até 100 artigos — não 2 por artigo. O INSERT ... RETURNING devolve o
 * id de cada cluster junto com o representative_article_id, então o
 * vínculo em article_clusters sai num segundo INSERT multi-linha.
 * Semântica idêntica ao createSingletonCluster de 1 artigo.
 */
export async function createSingletonClusters(
  pool: pg.Pool,
  articles: Array<{ id: string; title: string }>,
): Promise<string[]> {
  if (articles.length === 0) return [];
  const params: unknown[] = [];
  const values = articles
    .map((a, i) => {
      params.push(a.id, a.title);
      return `($${i * 2 + 1},$${i * 2 + 2})`;
    })
    .join(',');
  const { rows } = await queryWithDeadlockRetry<{
    id: string;
    representative_article_id: string;
  }>(
    pool,
    `INSERT INTO clusters (representative_article_id, title)
     VALUES ${values} RETURNING id, representative_article_id`,
    params,
  );
  const linkParams: unknown[] = [];
  const linkValues = rows
    .map((r, i) => {
      linkParams.push(r.representative_article_id, r.id);
      return `($${i * 2 + 1},$${i * 2 + 2})`;
    })
    .join(',');
  await queryWithDeadlockRetry(
    pool,
    `INSERT INTO article_clusters (article_id, cluster_id) VALUES ${linkValues} ON CONFLICT DO NOTHING`,
    linkParams,
  );
  return rows.map((r) => r.id);
}

async function updateSourceStatus(
  pool: pg.Pool,
  slug: string,
  error: string | null,
): Promise<void> {
  await queryWithDeadlockRetry(
    pool,
    'UPDATE sources SET last_fetched_at = now(), last_error = $2 WHERE slug = $1',
    [slug, error],
  );
}

export async function ingestSource(
  source: SourceConfig,
  ctx: DbContext | null,
  opts: { maxExcerptChars: number; youtubeApiKey: string | undefined; dryRun: boolean; retentionCutoff: Date },
): Promise<IngestStats> {
  const started = Date.now();
  const stats: IngestStats = {
    source: source.slug,
    type: source.type,
    fetched: 0,
    inserted: 0,
    duplicatesUrl: 0,
    duplicatesTitle: 0,
    clustered: 0,
    skippedTooOld: 0,
    skipped: false,
    durationMs: 0,
  };
  try {
    let articles: NormalizedArticle[] = [];

    if (source.type === 'youtube') {
      if (!opts.youtubeApiKey) {
        stats.skipped = true;
        stats.skipReason = 'skipped, sem chave (YOUTUBE_API_KEY ausente)';
        return stats;
      }
      if (!source.channel_id) {
        stats.skipped = true;
        stats.skipReason = 'skipped, sem channel_id (não verificado)';
        return stats;
      }
      articles = await fetchYoutubeChannel(
        opts.youtubeApiKey,
        { slug: source.slug, name: source.name, channelId: source.channel_id, category: source.category },
        opts.maxExcerptChars,
      );
    } else {
      const robots = await checkFeedAllowed(source.feed_url);
      if (!robots.allowed) {
        stats.skipped = true;
        stats.skipReason = 'robots_disallow';
        if (ctx) await updateSourceStatus(ctx.pool, source.slug, 'robots_disallow');
        return stats;
      }
      const result = await fetchRssFeed(source.feed_url, opts.maxExcerptChars);
      articles = result.items;
    }

    stats.fetched = articles.length;

    // Filtro de Fonte (só fontes com `allowed_fonte` em config — hoje
    // só o Netvasco, migration 010): só entram matérias cuja Fonte
    // casa com a allow-list (GE, X, Lance, UOL, Gazeta). Vale para o
    // caminho real e para o dry-run. `fetched` continua contando o
    // que o feed devolveu; o descarte vai para `skippedFonte`.
    if (source.type === 'rss' && source.allowed_fonte && source.allowed_fonte.length > 0) {
      const filtered = applyFonteFilter(articles, source.allowed_fonte);
      articles = filtered.kept;
      stats.skippedFonte = filtered.skippedFonte;
      log({
        level: 'info',
        msg: 'ingest_fonte_filter',
        source: source.slug,
        fetched: stats.fetched,
        kept: articles.length,
        skippedFonte: filtered.skippedFonte,
      });
    }

    if (opts.dryRun || !ctx) {
      // Dedup em memória: por url_hash e por similaridade de título.
      const seenHashes = new Set<string>();
      const seenTitles: string[] = [];
      for (const a of articles) {
        // Mesmo corte do caminho real: artigo anterior à retenção não
        // conta como inserido nem entra na amostra.
        if (a.publishedAt && a.publishedAt < opts.retentionCutoff) {
          stats.skippedTooOld++;
          continue;
        }
        if (seenHashes.has(a.urlHash)) {
          stats.duplicatesUrl++;
          continue;
        }
        seenHashes.add(a.urlHash);
        if (seenTitles.some((t) => isDuplicateTitle(a.title, t))) {
          stats.duplicatesTitle++;
          continue;
        }
        seenTitles.push(a.title);
        stats.inserted++;
        dryRunSample.push({
          title: a.title,
          source: source.slug,
          source_name: source.name,
          published_at: a.publishedAt?.toISOString() ?? null,
          url: a.url,
          image_url: a.imageUrl,
          ...(a.primarySource
            ? { primary_source: displayPrimarySource(a.primarySource) ?? a.primarySource }
            : {}),
        });
      }
    } else {
      for (const article of articles) {
        const res = await storeArticle(ctx, source, article);
        if (res.status === 'dup_url') stats.duplicatesUrl++;
        else if (res.status === 'dup_title') stats.duplicatesTitle++;
        else if (res.status === 'too_old') stats.skippedTooOld++;
        else if (res.status === 'taken_down') stats.skippedTakedown = (stats.skippedTakedown ?? 0) + 1;
        else {
          stats.inserted++;
          if (res.clusterId) stats.clustered++;
        }
      }
      await updateSourceStatus(ctx.pool, source.slug, null);
    }
  } catch (err) {
    stats.error = err instanceof Error ? err.message : String(err);
    if (ctx) {
      await updateSourceStatus(ctx.pool, source.slug, stats.error).catch(() => undefined);
    }
  } finally {
    stats.durationMs = Date.now() - started;
  }
  return stats;
}

export const dryRunSample: Array<{
  title: string;
  source: string;
  source_name: string;
  published_at: string | null;
  url: string;
  image_url: string | null;
  // Fonte primária exibida (só Netvasco, migration 010).
  primary_source?: string;
}> = [];

/**
 * Etapa 3.7 — ingestão de um canal do YouTube (tabela `videos`, NÃO
 * artigos). Coleta por RSS público do canal; sem robots check (ver
 * src/ingest/youtube-rss.ts: o feed é o mecanismo oficial de assinatura
 * do YouTube). O caminho antigo (type 'youtube' em sources.config.json,
 * via Data API search.list) continua existindo para as fontes de
 * notícias — os canais da 3.7 vivem em config/youtube.channels.json e
 * NÃO entram como artigos.
 */
export async function ingestYoutubeChannel(
  channel: YoutubeChannel,
  ctx: DbContext | null,
  opts: { maxExcerptChars: number; dryRun: boolean; retentionCutoff: Date },
): Promise<IngestStats> {
  const started = Date.now();
  const stats: IngestStats = {
    source: channel.slug,
    type: 'youtube-rss',
    fetched: 0,
    inserted: 0,
    duplicatesUrl: 0,
    duplicatesTitle: 0,
    clustered: 0,
    skippedTooOld: 0,
    skipped: false,
    durationMs: 0,
  };
  try {
    const videos = await fetchYoutubeChannelRss(channel, opts.maxExcerptChars);
    stats.fetched = videos.length;
    if (opts.dryRun || !ctx) {
      // Dedup em memória por video_id (o mesmo critério do banco) e por
      // título (re-upload: mesma regra da guarda de storeVideo).
      const seen = new Set<string>();
      const seenTitles: Array<{ title: string; publishedAt: Date | null }> = [];
      for (const v of videos) {
        if (v.publishedAt && v.publishedAt < opts.retentionCutoff) {
          stats.skippedTooOld++;
          continue;
        }
        if (seen.has(v.videoId)) {
          stats.duplicatesUrl++;
          continue;
        }
        seen.add(v.videoId);
        if (
          seenTitles.some((s) =>
            isSameTitleWithinWindow(v.title, v.publishedAt, s.title, s.publishedAt),
          )
        ) {
          stats.duplicatesTitle++;
          continue;
        }
        seenTitles.push({ title: v.title, publishedAt: v.publishedAt });
        stats.inserted++;
        dryRunSample.push({
          title: v.title,
          source: channel.slug,
          source_name: channel.name,
          published_at: v.publishedAt?.toISOString() ?? null,
          url: v.url,
          image_url: v.thumbnailUrl,
        });
      }
    } else {
      for (const video of videos) {
        const res = await storeVideo(ctx.pool, video, ctx.retentionCutoff);
        if (res.status === 'dup') stats.duplicatesUrl++;
        else if (res.status === 'dup_title') stats.duplicatesTitle++;
        else if (res.status === 'too_old') stats.skippedTooOld++;
        else if (res.status === 'taken_down') stats.skippedTakedown = (stats.skippedTakedown ?? 0) + 1;
        else stats.inserted++;
      }
    }
  } catch (err) {
    stats.error = err instanceof Error ? err.message : String(err);
  } finally {
    stats.durationMs = Date.now() - started;
  }
  return stats;
}

/** Executa uma rodada com no máximo `concurrency` fontes em paralelo. */
export async function runIngest(opts: {
  dryRun: boolean;
  concurrency?: number;
}): Promise<IngestStats[]> {
  const config = loadConfig();
  const concurrency = opts.concurrency ?? 3;
  const active = config.sources.filter((s) => s.active);
  log({ level: 'info', msg: 'ingest_start', dryRun: opts.dryRun, sources: active.length });

  let ctx: DbContext | null = null;
  if (!opts.dryRun) {
    const pool = getPool(config.databaseUrl);
    ctx = await loadDbContext(pool, config.dataRetentionDays);
  }

  const results: IngestStats[] = [];
  for (let i = 0; i < active.length; i += concurrency) {
    const batch = active.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map((s) =>
        ingestSource(s, ctx, {
          maxExcerptChars: config.maxExcerptChars,
          youtubeApiKey: config.youtubeApiKey,
          dryRun: opts.dryRun,
          retentionCutoff: ctx?.retentionCutoff ?? retentionCutoff(config.dataRetentionDays),
        }),
      ),
    );
    for (const r of batchResults) {
      results.push(r);
      log({ level: r.error ? 'error' : 'info', msg: 'ingest_source', ...r });
    }
  }

  // Etapa 3.7 — canais do YouTube (tabela `videos`, type 'youtube-rss'):
  // mesma rodada, mesmo lock, mesma concorrência. Sem YOUTUBE_API_KEY
  // a coleta continua por RSS (a chave só alimenta o enriquecimento,
  // que roda ao fim da rodada no POST /ingest — ver src/server.ts).
  const ytChannels = loadYoutubeChannels();
  log({ level: 'info', msg: 'ingest_youtube_start', dryRun: opts.dryRun, channels: ytChannels.length });
  const ytCutoff = ctx?.retentionCutoff ?? retentionCutoff(config.dataRetentionDays);
  for (let i = 0; i < ytChannels.length; i += concurrency) {
    const batch = ytChannels.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map((ch) =>
        ingestYoutubeChannel(ch, ctx, {
          maxExcerptChars: config.maxExcerptChars,
          dryRun: opts.dryRun,
          retentionCutoff: ytCutoff,
        }),
      ),
    );
    for (const r of batchResults) {
      results.push(r);
      log({ level: r.error ? 'error' : 'info', msg: 'ingest_source', ...r });
    }
  }

  const totals = results.reduce(
    (acc, r) => ({
      fetched: acc.fetched + r.fetched,
      inserted: acc.inserted + r.inserted,
      duplicatesUrl: acc.duplicatesUrl + r.duplicatesUrl,
      duplicatesTitle: acc.duplicatesTitle + r.duplicatesTitle,
      clustered: acc.clustered + r.clustered,
      skippedTooOld: acc.skippedTooOld + (r.skippedTooOld ?? 0),
      skippedTakedown: acc.skippedTakedown + (r.skippedTakedown ?? 0),
      skippedFonte: acc.skippedFonte + (r.skippedFonte ?? 0),
      errors: acc.errors + (r.error ? 1 : 0),
      skipped: acc.skipped + (r.skipped ? 1 : 0),
    }),
    { fetched: 0, inserted: 0, duplicatesUrl: 0, duplicatesTitle: 0, clustered: 0, skippedTooOld: 0, skippedTakedown: 0, skippedFonte: 0, errors: 0, skipped: 0 },
  );
  log({ level: 'info', msg: 'ingest_done', dryRun: opts.dryRun, ...totals });

  // Etapa 3.5 — retenção (DATA_RETENTION_DAYS, padrão 30): remove artigos
  // com published_at mais antigo que o prazo, ao fim de cada rodada real.
  // Com o corte na inserção (acima), a retenção aqui só remove artigos
  // que envelheceram ENTRE rodadas — os inseridos nesta rodada já
  // passaram pelo corte e ficam. Best-effort: se falhar, só loga — a
  // ingestão não falha por causa dela. Em dry-run não roda.
  if (!opts.dryRun && ctx) {
    try {
      const retention = await runRetention(ctx.pool, config.dataRetentionDays);
      log({ level: 'info', msg: 'retention_done', ...retention });
    } catch (err) {
      log({ level: 'error', msg: 'retention_error', err: String(err) });
    }
  }
  return results;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  runIngest({ dryRun })
    .then(async () => {
      if (dryRun) {
        const root = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '..',
          '..',
        );
        const outDir = path.join(root, 'data');
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, 'sample-articles.json');
        writeFileSync(outPath, JSON.stringify(dryRunSample, null, 2));
        log({ level: 'info', msg: 'dry_run_sample_written', path: outPath, count: dryRunSample.length });
      }
      await closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      log({ level: 'error', msg: 'ingest_fatal', err: String(err) });
      await closePool();
      process.exit(1);
    });
}
