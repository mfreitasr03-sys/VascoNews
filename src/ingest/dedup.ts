import { createHash } from 'node:crypto';

/** Normaliza a URL canônica para dedup: remove utm_*, fragmento. Mantém o resto intacto. */
export function canonicalUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    for (const key of [...u.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_') || key.toLowerCase() === 'fbclid' || key.toLowerCase() === 'gclid') {
        u.searchParams.delete(key);
      }
    }
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

/** sha256 da URL canônica — chave primária de dedup. */
export function urlHash(rawUrl: string): string {
  return createHash('sha256').update(canonicalUrl(rawUrl)).digest('hex');
}

/** Normaliza título: lowercase, sem acento, sem pontuação, espaços únicos. */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokens(titleNorm: string): Set<string> {
  const stop = new Set(['o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas', 'e', 'ou', 'para', 'com', 'por', 'que', 'se', 'um', 'uma']);
  return new Set(titleNorm.split(' ').filter((t) => t.length > 1 && !stop.has(t)));
}

/** Similaridade de Jaccard sobre tokens do título normalizado (0..1). */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(normalizeTitle(a));
  const tb = titleTokens(normalizeTitle(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const t of ta) if (tb.has(t)) intersection++;
  const union = ta.size + tb.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export const TITLE_SIMILARITY_THRESHOLD = 0.85;

/** True quando os títulos são similares o bastante para serem o mesmo fato. */
export function isDuplicateTitle(a: string, b: string, threshold = TITLE_SIMILARITY_THRESHOLD): boolean {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na && na === nb) return true;
  return titleSimilarity(a, b) >= threshold;
}
