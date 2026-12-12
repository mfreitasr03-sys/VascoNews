// global-setup.test.ts — a mensagem de falha de conexão do
// global-setup nunca pode conter a DATABASE_URL nem a senha
// (achado não-bloqueante das auditorias da PR #58: a mensagem
// incluía String(err); nas sondas saiu só host:porta, mas se o
// driver um dia incluir a connection string, a senha vazaria).

import { describe, it, expect } from 'vitest';
import { safeConnectionErrorDetail } from './global-setup.js';

const FAKE_URL = 'postgres://usuario:senha-falsa-secreta@localhost:59999/banco';

describe('safeConnectionErrorDetail', () => {
  it('devolve só o código, mesmo se a mensagem do driver contiver a URL/senha', () => {
    const err = Object.assign(new Error(`connect failed: ${FAKE_URL}`), {
      code: 'ECONNREFUSED',
    });
    const detail = safeConnectionErrorDetail(err);
    expect(detail).toBe('codigo ECONNREFUSED');
    expect(detail).not.toContain('senha-falsa-secreta');
    expect(detail).not.toContain(FAKE_URL);
    expect(detail).not.toContain('postgres://');
  });

  it('aceita código SQLSTATE do Postgres', () => {
    const err = Object.assign(new Error(`password authentication failed for ${FAKE_URL}`), {
      code: '28P01',
    });
    expect(safeConnectionErrorDetail(err)).toBe('codigo 28P01');
  });

  it('sem código válido, não inventa detalhe nem ecoa a mensagem', () => {
    for (const err of [
      new Error(FAKE_URL),
      { code: `x ${FAKE_URL}` },
      { code: 42 },
      null,
      undefined,
      FAKE_URL,
    ]) {
      const detail = safeConnectionErrorDetail(err);
      expect(detail).toBe('sem codigo de erro');
      expect(detail).not.toContain('senha-falsa-secreta');
    }
  });
});
