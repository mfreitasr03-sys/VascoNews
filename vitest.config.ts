import { defineConfig } from 'vitest/config';

// Os testes do backend vivem em test/. O app (app/) tem seu próprio
// vitest (jsdom + Testing Library) e NÃO deve ser coletado aqui — sem
// este include, `npm test` na raiz varreria app/src/test e falharia por
// falta de ambiente jsdom/setup.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['app/**', 'node_modules/**', 'dist/**'],
  },
});
