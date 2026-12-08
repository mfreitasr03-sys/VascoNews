import { describe, it, expect } from 'vitest';
import {
  canonicalUrl,
  urlHash,
  normalizeTitle,
  titleSimilarity,
  isDuplicateTitle,
} from '../src/ingest/dedup.js';

describe('canonicalUrl', () => {
  it('remove utm_*, fbclid e fragmento', () => {
    expect(
      canonicalUrl('https://vasconoticias.com.br/x/?utm_source=rss&utm_medium=rss&fbclid=abc#topo'),
    ).toBe('https://vasconoticias.com.br/x/');
    expect(canonicalUrl('https://exemplo.com/a/?b=1&utm_campaign=z')).toBe(
      'https://exemplo.com/a/?b=1',
    );
  });

  it('preserva query legítima', () => {
    expect(canonicalUrl('https://exemplo.com/busca?q=vasco&page=2')).toBe(
      'https://exemplo.com/busca?q=vasco&page=2',
    );
  });
});

describe('urlHash', () => {
  it('é estável e igual para URLs que só diferem por utm/fragmento', () => {
    const a = urlHash('https://vasconoticias.com.br/vasco-vence-classico/?utm_source=rss');
    const b = urlHash('https://vasconoticias.com.br/vasco-vence-classico/#x');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('difere para URLs diferentes', () => {
    expect(urlHash('https://a.com/1')).not.toBe(urlHash('https://a.com/2'));
  });
});

describe('normalizeTitle / similaridade', () => {
  it('normaliza acento, caixa e pontuação', () => {
    expect(normalizeTitle('Vasco VENCE o Clássico!')).toBe('vasco vence o classico');
    expect(normalizeTitle('  Base:  sub-20   estreia  ')).toBe('base sub 20 estreia');
  });

  it('títulos quase idênticos (só acento) têm similaridade 1', () => {
    expect(
      titleSimilarity(
        'Vasco vence o clássico e respira aliviado no Brasileirão',
        'Vasco vence o classico e respira aliviado no Brasileirao',
      ),
    ).toBe(1);
  });

  it('títulos de fatos diferentes têm similaridade baixa', () => {
    expect(
      titleSimilarity(
        'Vasco vence o clássico e respira aliviado no Brasileirão',
        'Base do Vasco: sub-20 estreia com vitória na Copinha',
      ),
    ).toBeLessThan(0.3);
  });

  it('isDuplicateTitle detecta o mesmo fato e rejeita fato diferente', () => {
    expect(
      isDuplicateTitle(
        'Vasco vence o clássico e respira aliviado no Brasileirão',
        'Vasco vence o classico e respira aliviado no Brasileirao',
      ),
    ).toBe(true);
    expect(
      isDuplicateTitle(
        'Vasco vence o clássico e respira aliviado no Brasileirão',
        'Base do Vasco: sub-20 estreia com vitória na Copinha',
      ),
    ).toBe(false);
  });
});
