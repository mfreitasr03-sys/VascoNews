// fonte.ts — marcador "Fonte:" do Netvasco e filtro de fonte primária.
//
// O feed do Netvasco (https://www.netvasco.com.br/news/rss.xml) não
// traz a origem da matéria num campo do RSS: cada item traz a origem
// como texto livre no fim do corpo da descrição, no formato
// "Fonte: <nome>" — ex.: "Fonte: ge", "Fonte: X do jornalista Jorge
// Nicola/Canal do Nicola", "Fonte: NETVASCO". O Netvasco republica
// conteúdo de outros veículos (e de posts do X); por decisão do
// Marlon (2026-12-09), o Vasco News só ingere o que ele republica de
// GE, X, Lance, UOL e Gazeta — e exibe APENAS a fonte primária (o
// veículo original), nunca "Netvasco".
//
// DECISÃO documentada (primeira ou última ocorrência?): vale a ÚLTIMA.
// Verificado no feed real de 2026-12-09: os itens com mais de um
// marcador (3 de 43) trazem um "Fonte:" por bloco de mídia embutido
// (vídeo/galeria), e o último é a linha de crédito que fecha o corpo
// ("<BR> <BR>Fonte: ..."). Nos 3 casos, todos os marcadores eram da
// mesma família (X/X, Youtube/Youtube), então a escolha não muda
// nenhuma decisão de admissão hoje; a última é a mais defensável
// como crédito do artigo.
//
// O filtro só se aplica a fontes com `allowed_fonte` em
// config/sources.config.json (hoje só o Netvasco). As demais fontes
// não passam por aqui.

import { stripHtml } from './rss.js';
import type { NormalizedArticle } from './rss.js';
import { extractXPost, rawBodyOf } from './x-post.js';

export type FonteVehicle = 'ge' | 'x' | 'lance' | 'uol' | 'gazeta';

/** Nome de exibição do veículo primário (o que o leitor vê). */
export const PRIMARY_SOURCE_DISPLAY: Record<FonteVehicle, string> = {
  ge: 'GE',
  x: 'X',
  lance: 'Lance!',
  uol: 'UOL',
  gazeta: 'Gazeta Esportiva',
};

/** Nome de exibição de um veículo primário gravado (chave ou null). */
export function displayPrimarySource(vehicle: string | null | undefined): string | null {
  if (!vehicle) return null;
  return (PRIMARY_SOURCE_DISPLAY as Record<string, string>)[vehicle] ?? vehicle;
}

/** Normalização para comparação: minúsculas, sem acentos, espaços colapsados. */
export function normalizeFonteText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Todos os valores do marcador "Fonte:" no texto, em ordem de aparição. */
export function extractFonteMarkers(text: string): string[] {
  const markers: string[] = [];
  const re = /Fonte:\s*([^\n\r<]{1,120})/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const value = m[1].replace(/\]\]>/g, '').trim();
    if (value) markers.push(value);
  }
  return markers;
}

/**
 * O marcador que vale: o ÚLTIMO (linha de crédito que fecha o corpo).
 * NULL quando o item não traz nenhum marcador — origem não comprovável.
 */
export function extractFonte(text: string): string | null {
  const markers = extractFonteMarkers(text);
  return markers.length > 0 ? markers[markers.length - 1] : null;
}

/**
 * Nome do jornalista quando a Fonte é "X do jornalista <Nome>/...".
 * Só esse padrão é parseado: os demais "X ..." (conta oficial, portal,
 * torcedor) não têm autor identificável com segurança. Devolve o nome
 * como veio (com a caixa original), sem o sufixo após "/".
 */
export function extractXAuthor(rawFonte: string): string | null {
  const m = rawFonte.match(/x\s+do jornalista\s+([^/]+)/i);
  if (!m) return null;
  const name = m[1].trim();
  return name || null;
}

export interface FonteMatch {
  vehicle: FonteVehicle;
  displayName: string;
  /** Texto completo do marcador, como veio ("X do jornalista ..."). */
  raw: string;
  /** Jornalista, só para X "do jornalista ..." — senão NULL. */
  author: string | null;
}

function startsAsWord(normalized: string, word: string): boolean {
  return (
    normalized === word ||
    normalized.startsWith(`${word} `) ||
    normalized.startsWith(`${word}(`)
  );
}

/**
 * Casa um valor de "Fonte:" com a allow-list (veículos em minúsculo,
 * sem acento). Devolve NULL quando não casa com nenhum veículo
 * permitido — item a descartar.
 *
 * - `ge`: Fonte começando com "ge" como palavra ("ge",
 *   "ge (texto), Flickr oficial do Vasco (foto)").
 * - `x`: Fonte "x" ou começando com "x " como token isolado
 *   ("x do jornalista ...", "x oficial do vasco",
 *   "x estagiario do vasco").
 * - `lance` / `uol` / `gazeta`: o nome como palavra em qualquer
 *   posição ("lance", "gazeta esportiva").
 */
export function matchFonte(fonte: string, allowlist: string[]): FonteMatch | null {
  const raw = fonte.trim();
  if (!raw) return null;
  const n = normalizeFonteText(raw);
  const allowed = new Set(allowlist.map((v) => normalizeFonteText(v)));
  if (allowed.has('ge') && startsAsWord(n, 'ge')) {
    return { vehicle: 'ge', displayName: PRIMARY_SOURCE_DISPLAY.ge, raw, author: null };
  }
  if (allowed.has('x') && (n === 'x' || n.startsWith('x '))) {
    return {
      vehicle: 'x',
      displayName: PRIMARY_SOURCE_DISPLAY.x,
      raw,
      author: extractXAuthor(raw),
    };
  }
  for (const v of ['lance', 'uol', 'gazeta'] as const) {
    if (!allowed.has(v)) continue;
    const words = n.split(/[^a-z0-9]+/).filter(Boolean);
    if (words.includes(v)) {
      return { vehicle: v, displayName: PRIMARY_SOURCE_DISPLAY[v], raw, author: null };
    }
  }
  return null;
}

export interface FonteDecision {
  admitted: boolean;
  vehicle: FonteVehicle | null;
  displayName: string | null;
  /** Texto completo do marcador (NULL quando não há marcador). */
  raw: string | null;
  author: string | null;
}

/** Decisão completa para um item: extrai, casa com a allow-list. */
export function decideFonte(descriptionText: string, allowlist: string[]): FonteDecision {
  const raw = extractFonte(descriptionText);
  if (!raw) {
    return { admitted: false, vehicle: null, displayName: null, raw: null, author: null };
  }
  const match = matchFonte(raw, allowlist);
  if (!match) {
    return { admitted: false, vehicle: null, displayName: null, raw, author: null };
  }
  return {
    admitted: true,
    vehicle: match.vehicle,
    displayName: match.displayName,
    raw: match.raw,
    author: match.author,
  };
}

/**
 * Texto da descrição de um item RSS normalizado, como veio no feed
 * (contentSnippet > content > contentEncoded). O marcador "Fonte:"
 * vive no FIM do corpo — o trecho curto (<=280 chars) da ingestão
 * NÃO o contém, por isso o filtro lê o texto completo aqui.
 */
export function descriptionTextOf(raw: Record<string, unknown>): string {
  const snippet = raw.contentSnippet;
  if (typeof snippet === 'string' && snippet.trim()) return snippet;
  const content = raw.content;
  if (typeof content === 'string' && content.trim()) return stripHtml(content);
  const encoded = raw.contentEncoded;
  if (typeof encoded === 'string' && encoded.trim()) return stripHtml(encoded);
  return '';
}

/**
 * Aplica o filtro de Fonte a um lote de artigos normalizados (só para
 * fontes com `allowed_fonte`). Mutação: nos admitidos, grava
 * primarySource (chave do veículo), primarySourceRaw (marcador
 * completo) e, quando o RSS não trouxe autor, o jornalista do X.
 * Quando o veículo é o X, extrai também a referência ao post
 * original (xPostUrl/xHasVideo — src/ingest/x-post.ts, migration
 * 016): é dela que o front monta o embed oficial, inclusive o
 * vídeo. Nos demais veículos (GE/Lance/UOL/Gazeta) a referência NÃO
 * é extraída, mesmo se o corpo citar um link do X — a mídia exibida
 * é a da fonte primária, e um link citado não é o post da matéria.
 * Devolve os admitidos + quantos foram descartados.
 */
export function applyFonteFilter(
  articles: NormalizedArticle[],
  allowlist: string[],
): { kept: NormalizedArticle[]; skippedFonte: number } {
  const kept: NormalizedArticle[] = [];
  let skippedFonte = 0;
  for (const article of articles) {
    const decision = decideFonte(descriptionTextOf(article.raw), allowlist);
    if (!decision.admitted) {
      skippedFonte++;
      continue;
    }
    article.primarySource = decision.vehicle;
    article.primarySourceRaw = decision.raw;
    if (!article.author && decision.author) article.author = decision.author;
    if (decision.vehicle === 'x') {
      const post = extractXPost(rawBodyOf(article.raw));
      article.xPostUrl = post?.url ?? null;
      article.xHasVideo = post?.hasVideo ?? false;
    }
    kept.push(article);
  }
  return { kept, skippedFonte };
}
