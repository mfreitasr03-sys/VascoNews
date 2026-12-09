// relevance.ts — pontuação de relevância Vasco 0-100 por artigo, só com regras
// baratas (pesos e cortes em config/relevance.json; nomes de pessoas —
// elenco/comissão e alvos de mercado — em config/squad.json).
//
// Bandas (configuráveis):
//   score >= ambiguous.max -> relevante, decidido pelas regras.
//   score <  ambiguous.min -> irrelevante, decidido pelas regras.
//   no meio                 -> ambíguo: vai para o LLM (ou fica com o score
//                             das regras quando não há LLM — fallback explícito).
//
// Decisão final de exibição no feed: score >= feed_cutoff (configurável).
// Artigo abaixo do corte fica oculto no feed, mas NÃO é apagado.

import { createHash } from 'node:crypto';
import { normalizeTitle } from '../ingest/dedup.js';
import { cleanForScoring } from './text.js';
import type { RelevanceConfig } from './config.js';

export interface RelevanceInput {
  title: string;
  excerpt: string;
  sourceSlug: string;
}

export interface RelevanceResult {
  score: number;
  signals: string[];
  ambiguous: boolean;
  relevantByRules: boolean;
}

/** sha256(título + "\n" + trecho limpo): chave de cache e de invalidação. */
export function contentHash(title: string, excerpt: string): string {
  const clean = cleanForScoring(title, excerpt);
  return createHash('sha256').update(`${clean.title}\n${clean.excerpt}`).digest('hex');
}

/** Pessoas da config encontradas no texto normalizado (sem acento). */
export function findPersons(textNorm: string, persons: string[]): string[] {
  const found: string[] = [];
  for (const p of persons) {
    const needle = normalizeTitle(p);
    if (!needle) continue;
    // Fronteira de palavra nos dois lados (evita "coutinho" casar "coutinhos").
    const re = new RegExp(`(^| )${escapeRegExp(needle)}( |$)`);
    if (re.test(` ${textNorm} `)) found.push(p);
  }
  return found;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsNorm(textNorm: string, term: string): boolean {
  const needle = normalizeTitle(term);
  if (!needle) return false;
  return new RegExp(`(^| )${escapeRegExp(needle)}( |$)`).test(` ${textNorm} `);
}

export function scoreRelevance(
  input: RelevanceInput,
  cfg: RelevanceConfig,
): RelevanceResult {
  const w = cfg.weights;
  const clean = cleanForScoring(input.title, input.excerpt);
  const titleNorm = normalizeTitle(clean.title);
  const excerptNorm = normalizeTitle(clean.excerpt);
  let score = 0;
  const signals: string[] = [];

  const add = (points: number, signal: string) => {
    if (points > 0) {
      score += points;
      signals.push(signal);
    }
  };

  // Clube no título: sinal mais forte. "vasco da gama" dá bônus.
  if (containsNorm(titleNorm, 'vasco')) {
    add(w.title_club ?? 70, 'title:vasco');
    if (
      cfg.signals.club_names.some(
        (c) => c !== 'vasco' && containsNorm(titleNorm, c),
      )
    ) {
      add(w.title_club_full_bonus ?? 10, 'title:vasco-da-gama');
    }
  }
  // Estádio e apelido no título.
  for (const term of cfg.signals.stadium) {
    if (containsNorm(titleNorm, term)) add(w.title_stadium ?? 65, `title:${term}`);
  }
  for (const term of cfg.signals.nicknames) {
    if (containsNorm(titleNorm, term)) add(w.title_nickname ?? 65, `title:${term}`);
  }
  // Pessoas (elenco/comissão) no título: primeira vale mais, demais somam
  // pouco, com teto total para os extras.
  const titlePersons = findPersons(titleNorm, cfg.signals.persons);
  if (titlePersons.length > 0) {
    add(w.title_person ?? 45, `title:person:${titlePersons[0]}`);
    const extraTotal = Math.min(
      (titlePersons.length - 1) * (w.title_person_extra ?? 10),
      w.title_person_extra_cap ?? 20,
    );
    if (extraTotal > 0) {
      add(extraTotal, `title:persons_extra:${titlePersons.slice(1).join(',')}`);
    }
  }

  // Trecho: sinais mais fracos (o trecho é curto e nem sempre existe).
  if (containsNorm(excerptNorm, 'vasco')) add(w.excerpt_club ?? 25, 'excerpt:vasco');
  for (const term of cfg.signals.stadium) {
    if (containsNorm(excerptNorm, term)) add(w.excerpt_stadium ?? 20, `excerpt:${term}`);
  }
  for (const term of cfg.signals.nicknames) {
    if (containsNorm(excerptNorm, term)) add(w.excerpt_nickname ?? 20, `excerpt:${term}`);
  }
  const excerptPersons = findPersons(excerptNorm, cfg.signals.persons).filter(
    (p) => !titlePersons.includes(p),
  );
  if (excerptPersons.length > 0) {
    add(w.excerpt_person ?? 20, `excerpt:person:${excerptPersons[0]}`);
    const extraTotal = Math.min(
      (excerptPersons.length - 1) * (w.excerpt_person_extra ?? 5),
      w.excerpt_person_extra_cap ?? 10,
    );
    if (extraTotal > 0) {
      add(extraTotal, `excerpt:persons_extra:${excerptPersons.slice(1).join(',')}`);
    }
  }

  // Fonte dedicada ao Vasco (ex.: vasco-noticias): prior fraco, nunca decide sozinho.
  if (cfg.signals.dedicated_sources.includes(input.sourceSlug)) {
    add(w.source_dedicated ?? 15, `source:${input.sourceSlug}`);
  }

  score = Math.max(0, Math.min(100, score));
  const ambiguous = score >= cfg.ambiguous.min && score < cfg.ambiguous.max;
  return {
    score,
    signals,
    ambiguous,
    relevantByRules: score >= cfg.ambiguous.max,
  };
}

/** Decisão final de exibição: score >= corte configurável. */
export function isFeedVisible(score: number, cfg: RelevanceConfig): boolean {
  return score >= cfg.feed_cutoff;
}
