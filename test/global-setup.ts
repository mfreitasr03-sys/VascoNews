// global-setup.ts — deixa EXPLÍCITO o estado do banco antes da suíte.
//
// Problema que isto resolve (2026-12-11): cada arquivo de teste de
// banco faz probe próprio e usa describe.skipIf(!dbAvailable). Sem
// DATABASE_URL (ou com o banco fora do ar), dezenas de testes de
// integração pulavam em silêncio e a suíte ficava "verde" sem provar
// nada — verde falso nas auditorias.
//
// Regra:
// - DATABASE_URL definida mas banco INACESSÍVEL: falha clara e
//   imediata. Quem configurou o banco espera cobertura de verdade;
//   pular tudo em silêncio é o pior resultado possível.
// - DATABASE_URL NÃO definida: aviso impossível de ignorar no topo
//   do relatório, mas a suíte roda (fluxo de quem trabalha sem banco
//   de propósito continua existindo — os testes de DB pulam e o
//   aviso diz exatamente isso).
//
// A URL nunca é impressa (pode conter senha) — e a mensagem de erro
// também não carrega String(err)/err.message: hoje o driver devolve
// só host:porta no ECONNREFUSED, mas se um dia a mensagem incluir a
// connection string, a senha vazaria no relatório. Só o CÓDIGO do
// erro (validado por formato) entra na mensagem.

import pg from 'pg';

/**
 * Detalhe seguro do erro de conexão para a mensagem de falha: só o
 * código (ex.: ECONNREFUSED, 28P01), validado por formato. Nunca a
 * mensagem do driver, que pode conter a connection string/senha.
 */
export function safeConnectionErrorDetail(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code)) {
    return `codigo ${code}`;
  }
  return 'sem codigo de erro';
}

export default async function globalSetup(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.warn(
      [
        '',
        '================================================================',
        'AVISO: DATABASE_URL nao definida.',
        'Os testes de integracao com Postgres (bolao, feed, takedowns,',
        'push, mercado, ingestao...) serao PULADOS. Uma suite verde',
        'nesta condicao NAO prova o backend. Para cobertura real:',
        '  DATABASE_URL=postgresql://... npm test',
        '================================================================',
        '',
      ].join('\n'),
    );
    return;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    throw new Error(
      `DATABASE_URL definida, mas o Postgres nao respondeu (${safeConnectionErrorDetail(err)}). ` +
        'A suite de integracao nao vai pular em silencio: corrija a URL, ' +
        'suba o banco, ou rode sem DATABASE_URL para pular os testes de DB de proposito.',
    );
  } finally {
    await pool.end();
  }
}
