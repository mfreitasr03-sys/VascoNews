// categories.ts — classificação por regras (palavras-chave configuráveis em
// config/categories.json). Uma categoria principal + até duas secundárias.
//
// Regra de ouro: artigo irrelevante (abaixo do corte de relevância) sempre
// recebe 'outros' — não faz sentido categorizar como "jogo" uma matéria
// sobre outro time só porque ela tem a palavra "jogo".
//
// Correspondência: expressões multi-palavra são casadas antes e CONSOMEM as
// palavras ("abre o jogo" é bastidores e não deve contar "jogo" para a
// categoria jogo). Sem isso, o idioma "abrir o jogo" (falar abertamente)
// viraria falso positivo de jogo.

import { normalizeTitle } from '../ingest/dedup.js';
import { cleanForScoring } from './text.js';
import type { CategoryConfig } from './config.js';

export interface CategoryResult {
  primary: string;
  secondary: string[];
  scores: Record<string, number>;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordRe(needle: string): RegExp {
  return new RegExp(`(^| )${escapeRegExp(needle)}( |$)`);
}

/**
 * Conta palavras-chave de cada categoria num texto normalizado.
 * Expressões multi-palavra primeiro (da mais longa para a mais curta),
 * consumindo o trecho casado; depois as palavras isoladas no que sobrou.
 */
export function scoreText(
  textNorm: string,
  categories: CategoryConfig['categories'],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of categories) counts[c.slug] = 0;
  let working = ` ${textNorm} `;

  const phrases: Array<{ slug: string; needle: string }> = [];
  for (const c of categories) {
    for (const kw of c.keywords) {
      const needle = normalizeTitle(kw);
      if (needle.includes(' ')) phrases.push({ slug: c.slug, needle });
    }
  }
  phrases.sort((a, b) => b.needle.length - a.needle.length);
  for (const { slug, needle } of phrases) {
    if (wordRe(needle).test(working)) {
      counts[slug]++;
      working = working.replace(
        new RegExp(`(^| )${escapeRegExp(needle)}( |$)`, 'g'),
        '$1$2',
      );
    }
  }
  for (const c of categories) {
    for (const kw of c.keywords) {
      const needle = normalizeTitle(kw);
      if (!needle || needle.includes(' ')) continue;
      if (wordRe(needle).test(working)) counts[c.slug]++;
    }
  }
  return counts;
}

export function classifyCategories(
  title: string,
  excerpt: string,
  relevant: boolean,
  cfg: CategoryConfig,
): CategoryResult {
  const scores: Record<string, number> = {};
  for (const c of cfg.categories) scores[c.slug] = 0;
  if (!relevant) {
    return { primary: 'outros', secondary: [], scores };
  }

  const clean = cleanForScoring(title, excerpt);
  const titleNorm = normalizeTitle(clean.title);
  const excerptNorm = normalizeTitle(clean.excerpt);
  const titleCounts = scoreText(titleNorm, cfg.categories);
  const excerptCounts = scoreText(excerptNorm, cfg.categories);
  const titleScores: Record<string, number> = {};
  for (const c of cfg.categories) {
    titleScores[c.slug] = titleCounts[c.slug] * cfg.title_weight;
    scores[c.slug] =
      titleCounts[c.slug] * cfg.title_weight +
      excerptCounts[c.slug] * cfg.excerpt_weight;
  }

  const priority = cfg.priority;
  const ranked = Object.entries(scores)
    .filter(([slug, s]) => s > 0)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      if (titleScores[b[0]] !== titleScores[a[0]]) {
        return titleScores[b[0]] - titleScores[a[0]];
      }
      return priority.indexOf(a[0]) - priority.indexOf(b[0]);
    });

  if (ranked.length === 0) {
    return { primary: 'outros', secondary: [], scores };
  }
  const primary = ranked[0][0];
  const secondary = ranked
    .slice(1)
    .filter(([, s]) => s >= cfg.secondary_min_score)
    .slice(0, cfg.max_secondary)
    .map(([slug]) => slug);
  return { primary, secondary, scores };
}
