// cluster.ts — agrupamento de notícias do mesmo fato (função pura, testável).
//
// Critérios (todos configuráveis em config/clustering.json):
//   1. similaridade de Jaccard do título >= title_threshold, OU
//   2. os artigos compartilham uma pessoa da config (elenco/comissão) E a
//      similaridade de título >= entity_title_threshold,
//   sempre dentro de window_hours entre as publicações.
//
// O representante do cluster é o artigo de maior relevância (empate: o mais
// antigo — quem noticiou primeiro). O título do cluster é o título do
// representante.

import { normalizeTitle, titleSimilarity } from '../ingest/dedup.js';
import { findPersons } from './relevance.js';
import type { ClusteringConfig } from './config.js';

export interface ClusterInput {
  id: string;
  title: string;
  excerpt: string;
  publishedAt: Date | null;
  relevance: number;
}

export interface ClusterGroup {
  members: ClusterInput[];
  representative: ClusterInput;
  latestPublishedAt: Date | null;
  maxRelevance: number;
}

function personsOf(a: ClusterInput, persons: string[]): string[] {
  return findPersons(normalizeTitle(a.title), persons);
}

function withinWindow(a: ClusterInput, b: ClusterInput, windowHours: number): boolean {
  if (!a.publishedAt || !b.publishedAt) return true;
  const diffMs = Math.abs(a.publishedAt.getTime() - b.publishedAt.getTime());
  return diffMs <= windowHours * 60 * 60 * 1000;
}

export function sameFact(
  a: ClusterInput,
  b: ClusterInput,
  cfg: ClusteringConfig,
  persons: string[],
): boolean {
  if (!withinWindow(a, b, cfg.window_hours)) return false;
  const sim = titleSimilarity(a.title, b.title);
  if (sim >= cfg.title_threshold) return true;
  if (sim >= cfg.entity_title_threshold) {
    const pa = personsOf(a, persons);
    if (pa.length === 0) return false;
    const pb = new Set(personsOf(b, persons));
    return pa.some((p) => pb.has(p));
  }
  return false;
}

function pickRepresentative(members: ClusterInput[]): ClusterInput {
  return [...members].sort((a, b) => {
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    const ta = a.publishedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const tb = b.publishedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return ta - tb;
  })[0];
}

/** Agrupa os artigos (ordem de entrada irrelevante; usa publishedAt). */
export function clusterArticles(
  articles: ClusterInput[],
  cfg: ClusteringConfig,
  persons: string[],
): ClusterGroup[] {
  const sorted = [...articles].sort((a, b) => {
    const ta = a.publishedAt?.getTime() ?? 0;
    const tb = b.publishedAt?.getTime() ?? 0;
    return ta - tb;
  });
  const groups: ClusterGroup[] = [];
  for (const article of sorted) {
    let placed: ClusterGroup | null = null;
    for (const g of groups) {
      if (g.members.some((m) => sameFact(article, m, cfg, persons))) {
        placed = g;
        break;
      }
    }
    if (placed) {
      placed.members.push(article);
    } else {
      groups.push({ members: [article], representative: article, latestPublishedAt: null, maxRelevance: 0 });
    }
  }
  for (const g of groups) {
    g.representative = pickRepresentative(g.members);
    g.latestPublishedAt = g.members.reduce<Date | null>((acc, m) => {
      if (!m.publishedAt) return acc;
      if (!acc || m.publishedAt > acc) return m.publishedAt;
      return acc;
    }, null);
    g.maxRelevance = Math.max(...g.members.map((m) => m.relevance));
  }
  return groups;
}
