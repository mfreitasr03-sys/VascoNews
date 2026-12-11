import { defineConfig } from 'vitest/config';

// Os testes do backend vivem em test/. O app (app/) tem seu próprio
// vitest (jsdom + Testing Library) e NÃO deve ser coletado aqui — sem
// este include, `npm test` na raiz varreria app/src/test e falharia por
// falta de ambiente jsdom/setup.
//
// Determinismo (correção dos erros/flakiness em paralelo, 2026-12-11):
// a suíte é de INTEGRAÇÃO — Postgres real compartilhado por todos os
// arquivos, servidor Fastify importado/bootado nos hooks, subprocesso
// de seed, e laços de espera legítimos de até 30 s (ex.: aguardar
// nenhuma edição do bolão 'open' para provar a edição vigente). Os
// padrões do vitest (teste 5 s, hook 10 s, workers = nº de CPUs)
// estouravam sob carga: hooks do bolão/takedowns davam timeout com
// vários arquivos disputando o mesmo banco numa VM pequena, embora
// passassem isolados. Por isso:
// - testTimeout/hookTimeout de 60 s: acima do maior orçamento de
//   espera já escrito nos testes (30 s) + boot do servidor; um teste
//   realmente travado ainda falha, só demora mais para declarar.
// - maxForks 2: todos os arquivos compartilham UM banco (estado
//   global: edição 'open' única, categorias, fontes). Mais workers
//   = mais contenção de CPU/locks e mais colisão de estado, sem
//   ganho proporcional numa VM pequena. A suíte continua paralela.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['app/**', 'node_modules/**', 'dist/**'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    poolOptions: {
      forks: { minForks: 1, maxForks: 2 },
    },
  },
});
