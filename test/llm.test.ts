import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import {
  AnthropicClient,
  MockClient,
  LlmError,
  validateClassifyResult,
  costUsd,
  estimateTokens,
} from '../src/llm/client.js';

const intel = loadIntelligenceConfig();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('validateClassifyResult', () => {
  const cats = ['jogo', 'mercado-da-bola', 'base', 'saf', 'bastidores', 'torcida', 'outros'];

  it('aceita resultado válido e normaliza', () => {
    const r = validateClassifyResult(
      { articleId: 'a1', relevance: 87.4, primaryCategory: 'jogo', secondaryCategories: ['base', 'torcida', 'saf'], summary: 'Resumo.' },
      cats,
    );
    expect(r).toEqual({
      articleId: 'a1',
      relevance: 87,
      primaryCategory: 'jogo',
      secondaryCategories: ['base', 'torcida'],
      summary: 'Resumo.',
    });
  });

  it('rejeita relevância fora de 0-100 e categoria inválida', () => {
    expect(validateClassifyResult({ articleId: 'a', relevance: 120, primaryCategory: 'jogo' }, cats)).toBeNull();
    expect(validateClassifyResult({ articleId: 'a', relevance: 50, primaryCategory: 'futebol' }, cats)).toBeNull();
    expect(validateClassifyResult({ articleId: 'a', relevance: 50 }, cats)).toBeNull();
    expect(validateClassifyResult(null, cats)).toBeNull();
  });

  it('secundária igual à principal é descartada', () => {
    const r = validateClassifyResult(
      { articleId: 'a', relevance: 50, primaryCategory: 'jogo', secondaryCategories: ['jogo', 'base'] },
      cats,
    );
    expect(r?.secondaryCategories).toEqual(['base']);
  });
});

describe('costUsd / estimateTokens', () => {
  it('1M in + 1M out no Haiku 5.5 = US$ 0,60', () => {
    expect(costUsd(1_000_000, 1_000_000, { input: 0.1, output: 0.5 })).toBeCloseTo(0.6, 10);
  });

  it('estimativa de tokens é ~4 caracteres por token', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });
});

describe('MockClient', () => {
  it('devolve as regras, custo zero, modelo mock', async () => {
    const mock = new MockClient(intel.relevance, intel.categories);
    expect(mock.isAvailable()).toBe(true);
    const { results, usage } = await mock.classifyBatch([
      { articleId: 'a1', title: 'Vasco vence o clássico', excerpt: 'O Vasco venceu por 2 a 0.' },
      { articleId: 'a2', title: 'Corinthians negocia André com o Napoli', excerpt: '' },
    ]);
    expect(results.get('a1')?.relevance).toBe(95); // 70 titulo + 25 trecho
    expect(results.get('a1')?.primaryCategory).toBe('jogo');
    expect(results.get('a2')?.relevance).toBe(0);
    expect(results.get('a2')?.primaryCategory).toBe('outros');
    expect(usage.costUsd).toBe(0);
    expect(usage.model).toBe('mock');
  });

  it('resumo do mock é o trecho (regras), sem inventar', async () => {
    const mock = new MockClient(intel.relevance, intel.categories);
    const s = await mock.summarizeCluster([
      { title: 'Vasco vence', excerpt: 'O Vasco venceu por 2 a 0 no São Januário.' },
    ]);
    expect(s).toBe('O Vasco venceu por 2 a 0 no São Januário.');
  });
});

describe('AnthropicClient', () => {
  it('exige chave no construtor', () => {
    expect(() => new AnthropicClient('', intel.llm)).toThrow('ANTHROPIC_API_KEY');
  });

  it('classifica em lote com fetch stubado e calcula custo', async () => {
    const body = {
      content: [
        {
          type: 'text',
          text: JSON.stringify([
            { articleId: 'a1', relevance: 90, primaryCategory: 'jogo', secondaryCategories: ['base'], summary: 'Vasco venceu.' },
          ]),
        },
      ],
      usage: { input_tokens: 1000, output_tokens: 100 },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
    const client = new AnthropicClient('sk-ant-test', intel.llm);
    const { results, usage } = await client.classifyBatch([
      { articleId: 'a1', title: 'Vasco vence', excerpt: '' },
    ]);
    expect(results.get('a1')?.relevance).toBe(90);
    expect(usage.tokensInput).toBe(1000);
    expect(usage.tokensOutput).toBe(100);
    expect(usage.costUsd).toBeCloseTo(1000 * 0.1e-6 + 100 * 0.5e-6, 10);
    expect(usage.model).toBe('claude-haiku-5-5');
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const [, opts] = (fetchMock as unknown as { mock: { calls: Array<[string, Record<string, unknown>]> } }).mock.calls[0];
    expect(opts.headers).toMatchObject({ 'x-api-key': 'sk-ant-test' });
    expect(JSON.parse(String(opts.body)).model).toBe('claude-haiku-5-5');
  });

  it('HTTP 401 vira LlmError (fallback explícito no pipeline)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 })),
    );
    const client = new AnthropicClient('sk-ant-test', intel.llm);
    await expect(
      client.classifyBatch([{ articleId: 'a1', title: 'Vasco vence', excerpt: '' }]),
    ).rejects.toBeInstanceOf(LlmError);
  });

  it('JSON inválido do LLM vira LlmError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ content: [{ type: 'text', text: 'não é json' }], usage: {} }),
            { status: 200 },
          ),
      ),
    );
    const client = new AnthropicClient('sk-ant-test', intel.llm);
    await expect(
      client.classifyBatch([{ articleId: 'a1', title: 'Vasco vence', excerpt: '' }]),
    ).rejects.toBeInstanceOf(LlmError);
  });
});
