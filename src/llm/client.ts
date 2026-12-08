// client.ts — interface substituível de LLM (Etapa 2).
//
//   LlmClient: contrato usado pelo pipeline de inteligência.
//   AnthropicClient: implementação real (API Anthropic, modelo claude-haiku-5-5,
//     chave SÓ por env ANTHROPIC_API_KEY). Processa em lote: até `batchSize`
//     artigos por chamada, pedindo um array JSON.
//   MockClient: implementação simulada para testes e avaliação — devolve o
//     resultado das REGRAS (nunca inventa resposta de LLM). Serve para validar
//     o pipeline sem chave e sem custo; os resultados saem marcados method='mock'.
//
// Sem chave no ambiente, o pipeline NÃO cria AnthropicClient: segue só com
// regras (fallback explícito, logado). Nenhuma chamada real é feita sem chave.

import type { LlmConfig } from '../intelligence/config.js';
import { classifyCategories } from '../intelligence/categories.js';
import { scoreRelevance } from '../intelligence/relevance.js';
import type { CategoryConfig, RelevanceConfig } from '../intelligence/config.js';
import { rulesSummary } from '../intelligence/summary.js';

export interface ClassifyItem {
  articleId: string;
  title: string;
  excerpt: string;
}

export interface ClassifyResult {
  articleId: string;
  relevance: number; // 0-100
  primaryCategory: string;
  secondaryCategories: string[];
  summary: string;
}

export interface LlmUsage {
  tokensInput: number;
  tokensOutput: number;
  costUsd: number;
  model: string;
}

export interface LlmBatchResult {
  results: Map<string, ClassifyResult>;
  usage: LlmUsage;
}

export interface LlmClient {
  readonly name: string;
  isAvailable(): boolean;
  classifyBatch(items: ClassifyItem[]): Promise<LlmBatchResult>;
  summarizeCluster(items: Array<{ title: string; excerpt: string }>): Promise<string>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export class LlmDailyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmDailyLimitError';
  }
}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

/** Estimativa grosseira de tokens (~4 caracteres por token) para o teto de custo. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function costUsd(
  tokensInput: number,
  tokensOutput: number,
  prices: { input: number; output: number },
): number {
  return (
    (tokensInput * prices.input) / 1_000_000 +
    (tokensOutput * prices.output) / 1_000_000
  );
}

const CLASSIFY_SYSTEM = [
  'Você classifica notícias de futebol para um agregador sobre o Vasco da Gama.',
  'Responda SOMENTE com um array JSON, sem texto fora dele.',
  'Para cada artigo, devolva: {"articleId": "...", "relevance": 0-100, "primaryCategory": "jogo|mercado-da-bola|base|saf|bastidores|torcida|outros", "secondaryCategories": ["..."], "summary": "resumo de ate 2 linhas, SOMENTE com base no titulo e no trecho dados; nunca invente fatos"}.',
  'relevance: 100 = a matéria é claramente sobre o Vasco da Gama (clube, elenco, comissão, São Januário, torcida); 0 = nada a ver com o Vasco.',
  'secondaryCategories: no máximo 2, diferentes da principal.',
].join('\n');

function classifyUserPrompt(items: ClassifyItem[]): string {
  const lines = items.map(
    (it, i) =>
      `${i + 1}. [${it.articleId}] Título: ${it.title}\n   Trecho: ${it.excerpt || '(sem trecho)'}`,
  );
  return `Classifique estes ${items.length} artigos:\n${lines.join('\n')}`;
}

/** Valida e normaliza um resultado vindo do LLM; false = descartar e usar regras. */
export function validateClassifyResult(
  raw: unknown,
  validCategories: string[],
): ClassifyResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.articleId !== 'string' || !r.articleId) return null;
  if (typeof r.relevance !== 'number' || r.relevance < 0 || r.relevance > 100) {
    return null;
  }
  if (typeof r.primaryCategory !== 'string' || !validCategories.includes(r.primaryCategory)) {
    return null;
  }
  const secondary = Array.isArray(r.secondaryCategories)
    ? (r.secondaryCategories as unknown[])
        .filter(
          (s): s is string =>
            typeof s === 'string' && validCategories.includes(s) && s !== r.primaryCategory,
        )
        .slice(0, 2)
    : [];
  const summary =
    typeof r.summary === 'string' && r.summary.trim()
      ? r.summary.trim().slice(0, 280)
      : '';
  return {
    articleId: r.articleId,
    relevance: Math.round(r.relevance),
    primaryCategory: r.primaryCategory,
    secondaryCategories: secondary,
    summary,
  };
}

export class AnthropicClient implements LlmClient {
  readonly name = 'anthropic';
  private readonly apiKey: string;
  private readonly cfg: LlmConfig;

  constructor(apiKey: string, cfg: LlmConfig) {
    if (!apiKey) throw new Error('AnthropicClient exige ANTHROPIC_API_KEY');
    this.apiKey = apiKey;
    this.cfg = cfg;
  }

  isAvailable(): boolean {
    return true;
  }

  private async callMessages(
    system: string,
    user: string,
  ): Promise<{ text: string; tokensInput: number; tokensOutput: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeout_ms);
    try {
      const res = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          max_tokens: this.cfg.max_output_tokens,
          system,
          messages: [{ role: 'user', content: user }],
        }),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        throw new LlmError(
          `Anthropic ${res.status}: ${body?.error?.message ?? 'erro sem detalhe'}`,
          res.status,
        );
      }
      const text = body?.content
        ?.filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('') ?? '';
      return {
        text,
        tokensInput: body?.usage?.input_tokens ?? estimateTokens(system + user),
        tokensOutput: body?.usage?.output_tokens ?? estimateTokens(text),
      };
    } catch (err) {
      if (err instanceof LlmError) throw err;
      throw new LlmError(
        `falha ao chamar Anthropic: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async classifyBatch(items: ClassifyItem[]): Promise<LlmBatchResult> {
    const batches: ClassifyItem[][] = [];
    for (let i = 0; i < items.length; i += this.cfg.batch_size) {
      batches.push(items.slice(i, i + this.cfg.batch_size));
    }
    const results = new Map<string, ClassifyResult>();
    let tokensInput = 0;
    let tokensOutput = 0;
    for (const batch of batches) {
      const { text, tokensInput: ti, tokensOutput: to } = await this.callMessages(
        CLASSIFY_SYSTEM,
        classifyUserPrompt(batch),
      );
      tokensInput += ti;
      tokensOutput += to;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new LlmError('LLM devolveu JSON invalido na classificacao em lote');
      }
      if (!Array.isArray(parsed)) {
        throw new LlmError('LLM devolveu JSON que nao e um array na classificacao');
      }
      for (const raw of parsed) {
        const valid = validateClassifyResult(raw, [
          'jogo',
          'mercado-da-bola',
          'base',
          'saf',
          'bastidores',
          'torcida',
          'outros',
        ]);
        if (valid) results.set(valid.articleId, valid);
      }
    }
    return {
      results,
      usage: {
        tokensInput,
        tokensOutput,
        costUsd: costUsd(tokensInput, tokensOutput, this.cfg.prices_usd_per_mtok),
        model: this.cfg.model,
      },
    };
  }

  async summarizeCluster(
    items: Array<{ title: string; excerpt: string }>,
  ): Promise<string> {
    const joined = items
      .map((it) => `- ${it.title}${it.excerpt ? ` — ${it.excerpt}` : ''}`)
      .join('\n');
    const { text } = await this.callMessages(
      'Você resume um grupo de notícias sobre o mesmo fato. Responda com no máximo 2 linhas, SOMENTE com base nos títulos e trechos dados. Nunca invente fatos, nomes, placares ou datas.',
      `Resuma este fato em até 2 linhas:\n${joined}`,
    );
    return text.trim().slice(0, 280) || rulesSummary(items[0]?.title ?? '', items[0]?.excerpt ?? '');
  }
}

/**
 * MockClient — simula o LLM com as MESMAS regras do pipeline. Não faz rede,
 * não custa nada, não inventa resposta de LLM. Usado em testes e na avaliação
 * (modo --llm mock) para validar o caminho com LLM sem chave real.
 */
export class MockClient implements LlmClient {
  readonly name = 'mock';
  private readonly relevanceCfg: RelevanceConfig;
  private readonly categoriesCfg: CategoryConfig;

  constructor(relevanceCfg: RelevanceConfig, categoriesCfg: CategoryConfig) {
    this.relevanceCfg = relevanceCfg;
    this.categoriesCfg = categoriesCfg;
  }

  isAvailable(): boolean {
    return true;
  }

  async classifyBatch(items: ClassifyItem[]): Promise<LlmBatchResult> {
    const results = new Map<string, ClassifyResult>();
    for (const it of items) {
      const rel = scoreRelevance(
        { title: it.title, excerpt: it.excerpt, sourceSlug: '' },
        this.relevanceCfg,
      );
      const relevant = rel.score >= this.relevanceCfg.feed_cutoff;
      const cats = classifyCategories(it.title, it.excerpt, relevant, this.categoriesCfg);
      results.set(it.articleId, {
        articleId: it.articleId,
        relevance: rel.score,
        primaryCategory: cats.primary,
        secondaryCategories: cats.secondary,
        summary: rulesSummary(it.title, it.excerpt),
      });
    }
    return {
      results,
      usage: { tokensInput: 0, tokensOutput: 0, costUsd: 0, model: 'mock' },
    };
  }

  async summarizeCluster(
    items: Array<{ title: string; excerpt: string }>,
  ): Promise<string> {
    const first = items[0];
    return rulesSummary(first?.title ?? '', first?.excerpt ?? '');
  }
}
