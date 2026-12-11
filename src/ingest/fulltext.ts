// fulltext.ts — coleta AUTOMÁTICA do texto completo da matéria
// (decisão de Marlon, 2026-12-09: publicar a matéria completa, tal
// qual o Netvasco faz, sob a base legal do art. 46, I, a da Lei
// 9.610/98, assumindo os riscos — ver docs/DECISOES.md).
//
// Como funciona:
//   - Ao fim de cada rodada de ingestão (POST /ingest, depois da
//     classificação — src/server.ts), busca o texto completo das
//     matérias recém-visíveis (score >= corte do feed) que ainda não
//     têm texto completo e nunca foram tentadas — ou cuja tentativa
//     falhou há mais de 24h e a matéria tem menos de 72h (LIMIT 50 por
//     rodada). A 1ª rodada após o deploy também cobre o backlog de
//     matérias visíveis antigas (publicadas há menos de 7 dias).
//   - Para cada matéria: (1) checa retirada ativa ANTES do fetch —
//     conteúdo retirado nunca é buscado nem armazenado; (2) aplica o
//     check de robots.txt existente à URL do artigo (mesma regra dos
//     feeds — se desautorizado, pula); (3) busca a página (timeout 5s,
//     User-Agent identificável) e extrai o corpo principal com
//     Mozilla Readability + jsdom.
//   - Só marca republicado_integral = true + republication_basis =
//     'excecao_art46' quando a extração devolve corpo real (>= 200
//     caracteres) — com a atribuição da fonte, que todo artigo já tem
//     (source + link original; autor quando assinado, senão NULL — a
//     exceção permite). Em qualquer falha, a matéria continua como
//     trecho curto + link (full_text NULL, republicado_integral
//     false) e o motivo fica em fulltext_status.
//   - FALHA GRAÇOSA É REGRA: nada aqui derruba a rodada de ingestão.
//     Cada matéria é tentada isoladamente (try/catch próprio) e a
//     função inteira também é protegida — erro inesperado vira
//     { error } no retorno, nunca exceção.
//
// Limites honestos (não há garantia de cobertura 100%):
//   - O portal pode bloquear o fetch (IP de datacenter, paywall,
//     anti-bot) — essas matérias ficam como trecho + link.
//   - A extração depende do HTML da página: paywall, vídeo sem texto
//     ou layout exótico devolvem corpo vazio/curto e são pulados.
//   - Opinião/análise/coluna ficam FORA da exceção do art. 46 (que
//     cobre notícia/artigo informativo) — risco residual, mitigado
//     pela retirada imediata. O classificador não distingue opinião
//     de notícia com segurança, então não há filtro por categoria
//     aqui: a decisão de Marlon cobre a matéria completa do feed.

import type pg from 'pg';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { checkFeedAllowed } from '../robots.js';
import { userAgent } from '../robots.js';
import { isArticleTakenDown } from './takedowns.js';
import { loadIntelligenceConfig } from '../intelligence/config.js';

/** Corpo extraído com menos que isto não é "matéria completa". */
export const FULLTEXT_MIN_CHARS = 200;

/** Timeout do fetch da página da matéria (env FULLTEXT_TIMEOUT_MS). */
export const FULLTEXT_TIMEOUT_MS =
  Number.parseInt(process.env.FULLTEXT_TIMEOUT_MS ?? '5000', 10) || 5000;

/** Concorrência do fetch de páginas (mesma da ingestão: 3). */
export const FULLTEXT_CONCURRENCY = 3;

/** Teto de matérias tentadas por rodada (env FULLTEXT_BATCH_LIMIT). */
export const FULLTEXT_BATCH_LIMIT =
  Number.parseInt(process.env.FULLTEXT_BATCH_LIMIT ?? '50', 10) || 50;

export interface FullTextStats {
  attempted: number;
  ok: number;
  failed: number;
  skippedRobots: number;
  skippedTakedown: number;
  durationMs: number;
  error?: string;
}

export interface FullTextDeps {
  fetchFn?: typeof fetch;
  robotsCheck?: (url: string) => Promise<{ allowed: boolean; reason: string }>;
}

/** Extrai o corpo principal de um HTML com Readability. NULL quando a
 * página não tem corpo aproveitável (paywall, vídeo, layout exótico).
 * `byline` é o autor detectado na página — fallback para
 * original_author quando o RSS não trouxe autor. */
export function extractArticleText(
  html: string,
  url: string,
): { text: string; byline: string | null } | null {
  let dom: JSDOM;
  try {
    dom = new JSDOM(html, { url });
  } catch {
    return null;
  }
  let parsed: ReturnType<Readability['parse']>;
  try {
    parsed = new Readability(dom.window.document).parse();
  } catch {
    return null;
  }
  if (!parsed?.textContent) return null;
  // Resíduo do embed oficial do X: o Readability devolve só texto e
  // o blockquote.twitter-tweet vira lixo no meio da matéria
  // ('https://x.com/<handle>/status/<id>/video/1">pic.twitter.com/<x>'
  // — observado em produção em 2026-12-11, artigo e5d965ac). O vídeo
  // em si volta pela referência x_post (migration 016); aqui só se
  // remove o resíduo para o texto exibido ficar limpo.
  const cleaned = parsed.textContent
    .replace(
      /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/\d+\/(?:video|photo)\/\d+">pic\.twitter\.com\/[A-Za-z0-9]+/gi,
      ' ',
    )
    .replace(/\bpic\.twitter\.com\/[A-Za-z0-9]+/gi, ' ');
  const text = cleaned.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  if (text.length < FULLTEXT_MIN_CHARS) return null;
  return { text, byline: parsed.byline?.trim() ? parsed.byline.trim() : null };
}

export type FetchFullTextResult =
  | { status: 'ok'; text: string; byline: string | null }
  | { status: 'failed'; reason: string }
  | { status: 'skipped_robots'; reason: string };

/** Busca a página da matéria e extrai o corpo. Não joga exceção para
 * os casos esperados (HTTP != 200, timeout, extração vazia) — devolve
 * { status, reason } para o chamador contar e logar. */
export async function fetchArticleFullText(
  url: string,
  deps: FullTextDeps = {},
): Promise<FetchFullTextResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const robotsCheck = deps.robotsCheck ?? checkFeedAllowed;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: 'failed', reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { status: 'failed', reason: 'invalid_url' };
  }
  const robots = await robotsCheck(url);
  if (!robots.allowed) return { status: 'skipped_robots', reason: robots.reason };
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: {
        'User-Agent': userAgent(),
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: AbortSignal.timeout(FULLTEXT_TIMEOUT_MS),
      redirect: 'follow',
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    return { status: 'failed', reason: name === 'TimeoutError' ? 'timeout' : 'fetch_error' };
  }
  if (!res.ok) return { status: 'failed', reason: `http_${res.status}` };
  let html: string;
  try {
    html = await res.text();
  } catch {
    return { status: 'failed', reason: 'read_error' };
  }
  const extracted = extractArticleText(html, url);
  if (!extracted) return { status: 'failed', reason: 'extract_empty' };
  return { status: 'ok', text: extracted.text, byline: extracted.byline };
}

interface Candidate {
  id: string;
  url: string;
  url_hash: string;
  original_author: string | null;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

/** Candidatos à coleta: visíveis no feed (score >= corte), sem texto
 * completo, publicados há menos de 7 dias, nunca tentados — ou com
 * tentativa falha/skipped há mais de 24h e matéria com menos de 72h
 * (retentativa limitada: portal bloqueado não é martelado a cada 10
 * min). A retirada ativa NÃO é filtrada aqui de propósito: ela é
 * checada por artigo (isArticleTakenDown) para contar skippedTakedown
 * e marcar o status — sem a checagem, uma matéria retirada e depois
 * revogada ficaria invisível para sempre no fulltext_status. */
async function listCandidates(
  pool: pg.Pool,
  cutoff: number,
  limit: number,
  onlyIds?: string[],
): Promise<Candidate[]> {
  const { rows } = await pool.query<Candidate>(
    `SELECT a.id, a.url, a.url_hash, a.original_author
       FROM articles a
       JOIN article_scores sc ON sc.article_id = a.id
      WHERE sc.relevance_score >= $1
        AND a.republicado_integral = false
        AND a.full_text IS NULL
        AND a.published_at > now() - make_interval(days => 7)
        AND (
          a.fulltext_status IS NULL
          OR (
            a.fulltext_status IN ('failed', 'skipped_robots', 'skipped_takedown')
            AND a.fulltext_attempted_at < now() - make_interval(hours => 24)
            AND a.published_at > now() - make_interval(hours => 72)
          )
        )
        AND ($3::uuid[] IS NULL OR a.id = ANY($3::uuid[]))
      ORDER BY a.published_at DESC
      LIMIT $2`,
    [cutoff, limit, onlyIds ?? null],
  );
  return rows;
}

/**
 * Coleta o texto completo das matérias visíveis sem ele. Best-effort:
 * nunca joga exceção — erro inesperado vira { error } no retorno.
 * Chamado ao fim da rodada de ingestão (POST /ingest), depois da
 * classificação; também pode rodar avulso (script/manual). `onlyIds`
 * restringe a coleta a artigos específicos (testes e backfill
 * dirigido) sem tocar no restante do banco.
 */
export async function fetchFullTextForVisible(
  pool: pg.Pool,
  deps: FullTextDeps = {},
  opts: { limit?: number; concurrency?: number; onlyIds?: string[] } = {},
): Promise<FullTextStats> {
  const started = Date.now();
  const stats: FullTextStats = {
    attempted: 0,
    ok: 0,
    failed: 0,
    skippedRobots: 0,
    skippedTakedown: 0,
    durationMs: 0,
  };
  try {
    const { relevance } = loadIntelligenceConfig();
    const limit = opts.limit ?? FULLTEXT_BATCH_LIMIT;
    const concurrency = opts.concurrency ?? FULLTEXT_CONCURRENCY;
    const candidates = await listCandidates(pool, relevance.feed_cutoff, limit, opts.onlyIds);
    for (let i = 0; i < candidates.length; i += concurrency) {
      const batch = candidates.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (c) => {
          stats.attempted++;
          try {
            // Retirada ativa: nunca buscar nem armazenar — e marca o
            // status para não tentar de novo antes de 24h.
            if (await isArticleTakenDown(pool, c.url_hash)) {
              stats.skippedTakedown++;
              await pool.query(
                `UPDATE articles SET fulltext_status = 'skipped_takedown', fulltext_attempted_at = now() WHERE id = $1`,
                [c.id],
              );
              log({ level: 'info', msg: 'fulltext_skipped_takedown', article_id: c.id });
              return;
            }
            const res = await fetchArticleFullText(c.url, deps);
            if (res.status === 'ok') {
              await pool.query(
                `UPDATE articles
                    SET full_text = $1,
                        original_author = COALESCE(original_author, $2),
                        republication_basis = 'excecao_art46',
                        republicado_integral = true,
                        fulltext_status = 'ok',
                        fulltext_attempted_at = now()
                  WHERE id = $3 AND republicado_integral = false`,
                [res.text, res.byline, c.id],
              );
              stats.ok++;
              log({ level: 'info', msg: 'fulltext_ok', article_id: c.id, chars: res.text.length });
            } else if (res.status === 'skipped_robots') {
              stats.skippedRobots++;
              await pool.query(
                `UPDATE articles SET fulltext_status = 'skipped_robots', fulltext_attempted_at = now() WHERE id = $1`,
                [c.id],
              );
              log({ level: 'info', msg: 'fulltext_skipped_robots', article_id: c.id, reason: res.reason });
            } else {
              stats.failed++;
              await pool.query(
                `UPDATE articles SET fulltext_status = 'failed', fulltext_attempted_at = now() WHERE id = $1`,
                [c.id],
              );
              log({ level: 'info', msg: 'fulltext_failed', article_id: c.id, reason: res.reason });
            }
          } catch (err) {
            // Uma matéria nunca derruba as demais nem a rodada.
            stats.failed++;
            log({ level: 'error', msg: 'fulltext_error', article_id: c.id, err: String(err) });
            try {
              await pool.query(
                `UPDATE articles SET fulltext_status = 'failed', fulltext_attempted_at = now() WHERE id = $1`,
                [c.id],
              );
            } catch {
              // Banco fora do ar: a rodada já falharia por si — só não
              // mascara o erro original com outro.
            }
          }
        }),
      );
    }
  } catch (err) {
    stats.error = err instanceof Error ? err.message : String(err);
    log({ level: 'error', msg: 'fulltext_batch_error', err: stats.error });
  } finally {
    stats.durationMs = Date.now() - started;
  }
  return stats;
}
