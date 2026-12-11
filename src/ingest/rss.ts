import Parser from 'rss-parser';
import { userAgent } from '../robots.js';
import { canonicalUrl, urlHash } from './dedup.js';

export interface NormalizedArticle {
  externalId: string | null;
  url: string;
  urlHash: string;
  title: string;
  excerpt: string;
  imageUrl: string | null;
  publishedAt: Date | null;
  lang: string;
  // Autor original da matéria (regra 1 da republicação integral,
  // art. 46, I, a: menção do nome do autor, se assinado). Vem do RSS
  // (dc:creator / author) quando o feed o traz; NULL quando não
  // assinado — a exceção permite, e a atribuição da publicação
  // (source + link) continua obrigatória. Gravado em
  // articles.original_author pela ingestão (src/ingest/run.ts).
  author: string | null;
  // Fonte primária (só Netvasco, migration 010 — ver src/ingest/fonte.ts):
  // chave do veículo original ("ge" | "x" | "lance" | "uol" | "gazeta")
  // e o texto completo do marcador "Fonte:". NULL nas demais fontes.
  // Gravados em articles.primary_source / primary_source_raw.
  primarySource?: string | null;
  primarySourceRaw?: string | null;
  // Referência ao post original do X (só quando a fonte primária é
  // "x", migration 016 — ver src/ingest/x-post.ts): URL canônica do
  // post e se ele tem vídeo. NULL/false nas demais fontes e quando
  // o corpo do item não traz link de status. Gravados em
  // articles.x_post_url / x_has_video. Nunca baixamos nem hospedamos
  // o vídeo — o front exibe pelo embed oficial do X.
  xPostUrl?: string | null;
  xHasVideo?: boolean;
  raw: Record<string, unknown>;
}

const RSS_TIMEOUT_MS = Number.parseInt(process.env.RSS_FETCH_TIMEOUT_MS ?? '20000', 10) || 20000;

const parser = new Parser({
  timeout: RSS_TIMEOUT_MS,
  headers: { 'User-Agent': userAgent() },
  customFields: {
    item: [
      ['media:thumbnail', 'mediaThumbnail'],
      ['media:content', 'mediaContent'],
      ['content:encoded', 'contentEncoded'],
      ['dc:creator', 'dcCreator'],
    ],
  },
});

export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function truncateExcerpt(text: string, maxChars: number): string {
  const clean = stripHtml(text);
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > maxChars * 0.5 ? lastSpace : maxChars).trim()}…`;
}

function pickImage(item: Parser.Item & Record<string, unknown>): string | null {
  const enclosure = item.enclosure as { url?: string } | undefined;
  if (enclosure?.url) return enclosure.url;
  const thumb = item.mediaThumbnail as { $?: { url?: string } } | undefined;
  if (thumb?.$?.url) return thumb.$.url;
  const media = item.mediaContent as { $?: { url?: string } } | undefined;
  if (media?.$?.url) return media.$.url;
  const content = (item.contentEncoded as string | undefined) ?? (item.content as string | undefined) ?? '';
  const m = content.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (m) return m[1];
  return null;
}

/** Normaliza um item RSS/Atom para o formato de artigo do Vasco News. */
export function normalizeRssItem(
  item: Parser.Item & Record<string, unknown>,
  maxExcerptChars: number,
): NormalizedArticle | null {
  const link = typeof item.link === 'string' ? item.link.trim() : '';
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!link || !title) return null;
  const description =
    (typeof item.contentSnippet === 'string' && item.contentSnippet) ||
    (typeof item.content === 'string' && item.content) ||
    (typeof item.summary === 'string' && item.summary) ||
    '';
  // Alguns feeds (ESPN) publicam literalmente `<description>null</description>`
  // quando não há resumo — o texto "null" não é um trecho, é ausência dele.
  const cleanDescription =
    description.trim().toLowerCase() === 'null' ||
    description.trim().toLowerCase() === 'undefined'
      ? ''
      : description;
  const publishedAt = item.isoDate
    ? new Date(item.isoDate)
    : item.pubDate
      ? new Date(item.pubDate)
      : null;
  // Autor: rss-parser já mapeia dc:creator -> creator e <author> ->
  // author por padrão; o customField dcCreator é o reforço. Nomes
  // vazios ou o literal "null" não são autor.
  const rawAuthor =
    (typeof item.creator === 'string' && item.creator) ||
    (typeof item.author === 'string' && item.author) ||
    (typeof item.dcCreator === 'string' && item.dcCreator) ||
    '';
  const cleanAuthor = rawAuthor.trim();
  const author =
    cleanAuthor && cleanAuthor.toLowerCase() !== 'null' ? cleanAuthor : null;
  return {
    externalId: typeof item.guid === 'string' ? item.guid : null,
    url: canonicalUrl(link),
    urlHash: urlHash(link),
    title,
    excerpt: truncateExcerpt(cleanDescription, maxExcerptChars),
    imageUrl: pickImage(item),
    publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
    lang: 'pt-BR',
    author,
    primarySource: null,
    primarySourceRaw: null,
    xPostUrl: null,
    xHasVideo: false,
    raw: item as unknown as Record<string, unknown>,
  };
}

export interface FetchResult {
  items: NormalizedArticle[];
  fetchedAt: Date;
}

/** Busca um feed RSS/Atom e retorna os itens normalizados. */
export async function fetchRssFeed(feedUrl: string, maxExcerptChars: number): Promise<FetchResult> {
  const feed = await parser.parseURL(feedUrl);
  const items: NormalizedArticle[] = [];
  for (const item of feed.items ?? []) {
    const normalized = normalizeRssItem(
      item as unknown as Parser.Item & Record<string, unknown>,
      maxExcerptChars,
    );
    if (normalized) items.push(normalized);
  }
  return { items, fetchedAt: new Date() };
}
