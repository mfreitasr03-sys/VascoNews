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
  // Nomes do elenco (config/squad.json, só `squad` — NÃO alvos de mercado):
  // sem eles a regra de desempenho não se aplica (comportamento antigo).
  // O chamador de produção (src/intelligence/run.ts) passa cfg.squad.squad.
  squadNames: string[] = [],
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

  // Desempenho de jogador do elenco -> Jogo (PR categorias-e-imagens).
  // Exige NOME DO ELENCO + SINAL DE DESEMPENHO EM CAMPO (cfg.player_performance)
  // NO TÍTULO — o trecho não conta. Trechos trazem elogio genérico e
  // boilerplate de SEO ("Destaque do Vasco na temporada, ... veja. O post
  // ... apareceu primeiro em ..."), que promoveria indevidamente a Jogo
  // uma notícia de treino nas férias ("De férias, Robert Renan treina em
  // clube de Brasília", eval-30, rotulado bastidores). A manchete define
  // do que a notícia trata. Se houver qualquer palavra-chave de mercado, o
  // mercado ganha e o bônus NÃO se aplica: "Jogadas de Igor Formiga,
  // cogitado no Vasco" (Igor Formiga é do elenco, mas 'cogitado' é mercado)
  // continua mercado, não jogo. E "Jogadas de Kaio Pantaleão, cogitado no
  // Vasco" nem chega aqui como jogador: Kaio Pantaleão não está no elenco.
  // O bônus (2 acertos no título) faz jogo vencer o ranking sem apagar os
  // demais scores — as secundárias continuam calculadas normalmente.
  const marketScore = scores['mercado-da-bola'] ?? 0;
  if (marketScore === 0 && squadNames.length > 0) {
    const text = ` ${titleNorm} `;
    const perfKeywords = cfg.player_performance?.keywords ?? [];
    const hasPlayer = squadNames.some((n) => wordRe(normalizeTitle(n)).test(text));
    const hasPerf = perfKeywords.some((k) => wordRe(normalizeTitle(k)).test(text));
    if (hasPlayer && hasPerf) {
      const bonus = 2 * cfg.title_weight;
      scores['jogo'] = Math.max(scores['jogo'] ?? 0, bonus);
      titleScores['jogo'] = Math.max(titleScores['jogo'] ?? 0, bonus);
    }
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
