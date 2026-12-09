import { describe, expect, it } from 'vitest';
import {
  getActiveSponsor,
  isSponsorActive,
  SPONSORS,
  TODO_SOCIO_LINK,
  type Sponsor,
} from '../config/sponsors';

const base: Sponsor = {
  id: 'teste',
  title: 'TESTE',
  subtitle: 'sub',
  ctaLabel: 'CTA',
  ctaLink: 'https://exemplo.com',
};

describe('patrocinadores', () => {
  it('o Sócio Torcedor é o primeiro patrocinador ativo', () => {
    const active = getActiveSponsor();
    expect(active?.id).toBe('socio-torcedor');
    expect(active?.title).toBe('SEJA SÓCIO');
    expect(active?.titleAccent).toBe('GIGANTE');
  });

  it('o link do Sócio Torcedor está marcado como pendente', () => {
    expect(SPONSORS[0]?.ctaLink).toBe(TODO_SOCIO_LINK);
  });

  it('respeita início e fim da veiculação', () => {
    const now = new Date('2026-12-08T12:00:00Z');
    expect(isSponsorActive({ ...base, startsAt: '2026-12-09T00:00:00Z' }, now)).toBe(false);
    expect(isSponsorActive({ ...base, endsAt: '2026-12-07T00:00:00Z' }, now)).toBe(false);
    expect(
      isSponsorActive(
        { ...base, startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-31T00:00:00Z' },
        now,
      ),
    ).toBe(true);
  });

  it('retorna null sem patrocinador ativo', () => {
    expect(getActiveSponsor([], new Date())).toBeNull();
    expect(
      getActiveSponsor(
        [{ ...base, endsAt: '2026-01-01T00:00:00Z' }],
        new Date('2026-12-08T00:00:00Z'),
      ),
    ).toBeNull();
  });
});
