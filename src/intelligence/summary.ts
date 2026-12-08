// summary.ts — resumo extrativo de até 2 linhas, gerado APENAS com base no
// título e no trecho já armazenados. Nunca inventa fatos: o resumo é o trecho
// do artigo representante (ou o título, quando não há trecho), cortado em no
// máximo 2 linhas (~280 caracteres, o mesmo teto do trecho).

import { stripFeedBoilerplate } from './text.js';

export const SUMMARY_MAX_CHARS = 280;

/** Corta o texto em no máximo `maxChars`, sem cortar palavra no meio. */
export function truncateSummary(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : maxChars).trim()}…`;
}

/** Resumo por regras de um artigo: trecho (sem o sufixo do feed) se houver, senão o título. */
export function rulesSummary(title: string, excerpt: string): string {
  const base = stripFeedBoilerplate(excerpt).trim() ? stripFeedBoilerplate(excerpt) : title;
  return truncateSummary(base);
}

/**
 * Resumo de um cluster: usa o trecho do representante; se vazio, o título
 * dele; se ainda assim vazio, o título do artigo mais recente do cluster.
 */
export function clusterSummary(
  articles: Array<{ title: string; excerpt: string }>,
  representativeIndex = 0,
): string {
  const rep = articles[representativeIndex];
  if (rep) {
    const s = rulesSummary(rep.title, rep.excerpt);
    if (s) return s;
  }
  for (const a of articles) {
    if (a.title.trim()) return truncateSummary(a.title);
  }
  return '';
}
