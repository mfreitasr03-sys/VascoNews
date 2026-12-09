// config.ts — carrega os JSONs de configuração da Etapa 2.
// Nenhum peso, corte, palavra-chave ou preço vive fixo no código: tudo vem
// destes arquivos (editáveis sem rebuild) com override por env onde faz
// sentido (chave, modelo, limite diário, tamanho do lote).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function rootDir(): string {
  // Este arquivo vive em src/intelligence/; a raiz do projeto fica 2 níveis acima.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function configPath(name: string): string {
  return path.join(rootDir(), 'config', name);
}

export function loadJson<T>(name: string): T {
  const raw = readFileSync(configPath(name), 'utf8');
  return JSON.parse(raw) as T;
}

export interface RelevanceConfig {
  version: number;
  feed_cutoff: number;
  ambiguous: { min: number; max: number };
  weights: Record<string, number>;
  signals: {
    club_names: string[];
    stadium: string[];
    nicknames: string[];
    // Populado pelo loader a partir de config/squad.json (não vem de
    // relevance.json): elenco/comissão + alvos de mercado, somados.
    persons: string[];
    dedicated_sources: string[];
  };
}

/** Elenco/comissão + alvos de mercado (config/squad.json). */
export interface SquadConfig {
  version: number;
  squad: string[];
  market_targets: string[];
  notes?: string[];
}

export interface CategoryConfig {
  version: number;
  title_weight: number;
  excerpt_weight: number;
  secondary_min_score: number;
  max_secondary: number;
  priority: string[];
  categories: Array<{ slug: string; name: string; keywords: string[] }>;
  // Sinais de desempenho em campo (PR categorias-e-imagens): combinados
  // com um nome do elenco (config/squad.json, só `squad`), levam o artigo
  // para Jogo — desde que não haja sinal de mercado. Opcional: configs
  // antigas sem a chave simplesmente não aplicam o bônus.
  player_performance?: { keywords: string[]; notes?: string };
}

export interface ClusteringConfig {
  version: number;
  window_hours: number;
  title_threshold: number;
  entity_title_threshold: number;
}

export interface LlmConfig {
  version: number;
  model: string;
  batch_size: number;
  daily_cost_limit_usd: number;
  max_output_tokens: number;
  timeout_ms: number;
  prices_usd_per_mtok: { input: number; output: number };
  price_source?: string;
}

export interface IntelligenceConfig {
  relevance: RelevanceConfig;
  categories: CategoryConfig;
  clustering: ClusteringConfig;
  llm: LlmConfig;
  squad: SquadConfig;
  anthropicApiKey: string | undefined;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadIntelligenceConfig(): IntelligenceConfig {
  const relevance = loadJson<RelevanceConfig>('relevance.json');
  const categories = loadJson<CategoryConfig>('categories.json');
  const clustering = loadJson<ClusteringConfig>('clustering.json');
  const llmFile = loadJson<LlmConfig>('llm.json');
  // Nomes de pessoas vivem em config/squad.json (elenco + alvos de
  // mercado), nunca fixos no código nem em relevance.json. O loader soma
  // os dois arrays em signals.persons: nas regras, alvo de mercado pontua
  // igual a nome de elenco (título +45, trecho +20) — a separação no
  // arquivo documenta o status do nome, não pesos diferentes.
  const squad = loadJson<SquadConfig>('squad.json');
  relevance.signals.persons = [...squad.squad, ...squad.market_targets];
  const llm: LlmConfig = {
    ...llmFile,
    model: process.env.LLM_MODEL || llmFile.model,
    batch_size: envInt('LLM_BATCH_SIZE', llmFile.batch_size),
    daily_cost_limit_usd: envInt(
      'LLM_DAILY_COST_LIMIT_USD',
      llmFile.daily_cost_limit_usd,
    ),
  };
  return {
    relevance,
    categories,
    clustering,
    llm,
    squad,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  };
}
