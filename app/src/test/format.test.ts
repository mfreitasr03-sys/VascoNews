import { describe, expect, it, vi, afterEach } from 'vitest';
import { formatFullDate, formatRelative } from '../lib/format';

describe('formatRelative', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retorna vazio sem data', () => {
    expect(formatRelative(null)).toBe('');
    expect(formatRelative('invalida')).toBe('');
  });

  it('agora, minutos, horas e ontem', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
    expect(formatRelative('2026-12-08T12:00:00.000Z')).toBe('agora');
    expect(formatRelative('2026-12-08T11:30:00.000Z')).toBe('há 30 min');
    expect(formatRelative('2026-12-08T09:00:00.000Z')).toBe('há 3 h');
    expect(formatRelative('2026-12-07T12:00:00.000Z')).toBe('ontem');
    expect(formatRelative('2026-12-05T12:00:00.000Z')).toBe('há 3 dias');
  });

  it('data completa em pt-BR', () => {
    const out = formatFullDate('2026-12-08T10:30:00.000Z');
    expect(out).toContain('2026');
    expect(out).toContain('dezembro');
  });
});
