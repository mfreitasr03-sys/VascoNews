// fonte.test.ts — marcador "Fonte:" do Netvasco e filtro de fonte primária
// (migration 010). Exemplos REAIS do feed
// https://www.netvasco.com.br/news/rss.xml (verificado ao vivo em
// 2026-12-09): "Fonte: ge", "Fonte: ge (texto), Flickr oficial do Vasco
// (foto)", "Fonte: X do jornalista Gustavo Cunha/Colina 1927",
// "Fonte: X Estagiário do Vasco", "Fonte: NETVASCO",
// "Fonte: Instagram NewsColina", "Fonte: Jogada10".

import { describe, it, expect } from 'vitest';
import {
  normalizeFonteText,
  extractFonteMarkers,
  extractFonte,
  extractXAuthor,
  matchFonte,
  decideFonte,
} from '../src/ingest/fonte.js';

const ALLOW = ['ge', 'x', 'lance', 'uol', 'gazeta'];

describe('normalizeFonteText', () => {
  it('minúsculas, sem acentos, espaços colapsados', () => {
    expect(normalizeFonteText('  X do jornalista Gustavo Cunha/Colina 1927 ')).toBe(
      'x do jornalista gustavo cunha/colina 1927',
    );
    expect(normalizeFonteText('X Estagiário do Vasco')).toBe('x estagiario do vasco');
    expect(normalizeFonteText('GE')).toBe('ge');
  });
});

describe('extractFonteMarkers / extractFonte', () => {
  it('um marcador no fim do corpo', () => {
    const body = 'Texto da matéria...<BR><BR>Fonte: ge';
    expect(extractFonteMarkers(body)).toEqual(['ge']);
    expect(extractFonte(body)).toBe('ge');
  });

  it('vale o ÚLTIMO marcador (linha de crédito que fecha o corpo)', () => {
    // Item real: um "Fonte:" por bloco de mídia embutido; o último
    // fecha o corpo. Em 2026-12-09, os 3 itens multi-marcador tinham
    // todos os marcadores da mesma família.
    const body =
      'Texto...<BR>Fonte: X do governador eleito Douglas Ruas' +
      '<BR><BR>Fonte: X Atenção Vascaínos';
    expect(extractFonteMarkers(body)).toEqual([
      'X do governador eleito Douglas Ruas',
      'X Atenção Vascaínos',
    ]);
    expect(extractFonte(body)).toBe('X Atenção Vascaínos');
  });

  it('sem marcador → NULL (origem não comprovável)', () => {
    expect(extractFonte('Texto sem crédito nenhum.')).toBeNull();
    expect(extractFonteMarkers('Texto sem crédito nenhum.')).toEqual([]);
  });

  it('valor com "ge (texto), Flickr..." é um só marcador', () => {
    expect(extractFonte('Texto...<BR><BR>Fonte: ge (texto), Flickr oficial do Vasco (foto)')).toBe(
      'ge (texto), Flickr oficial do Vasco (foto)',
    );
  });
});

describe('extractXAuthor', () => {
  it('"X do jornalista Jorge Nicola/Canal do Nicola" → "Jorge Nicola"', () => {
    expect(extractXAuthor('X do jornalista Jorge Nicola/Canal do Nicola')).toBe('Jorge Nicola');
    expect(extractXAuthor('X do jornalista Gustavo Cunha/Colina 1927')).toBe('Gustavo Cunha');
    expect(extractXAuthor('X do jornalista Emerson Rocha/Atenção Vascaínos')).toBe(
      'Emerson Rocha',
    );
  });

  it('outros "X ..." não têm autor parseável', () => {
    expect(extractXAuthor('X Estagiário do Vasco')).toBeNull();
    expect(extractXAuthor('X oficial do Vasco')).toBeNull();
    expect(extractXAuthor('X do governador eleito Douglas Ruas')).toBeNull();
    expect(extractXAuthor('ge')).toBeNull();
  });
});

describe('matchFonte', () => {
  it('"Fonte: ge" → ge', () => {
    expect(matchFonte('ge', ALLOW)).toMatchObject({ vehicle: 'ge', displayName: 'GE' });
  });

  it('"Fonte: ge (texto), Flickr..." → ge (crédito de foto não muda o veículo)', () => {
    expect(matchFonte('ge (texto), Flickr oficial do Vasco (foto)', ALLOW)).toMatchObject({
      vehicle: 'ge',
      displayName: 'GE',
    });
  });

  it('"Fonte: X do jornalista ..." → x, com autor', () => {
    expect(matchFonte('X do jornalista Gustavo Cunha/Colina 1927', ALLOW)).toMatchObject({
      vehicle: 'x',
      displayName: 'X',
      author: 'Gustavo Cunha',
    });
  });

  it('"Fonte: X Estagiário do Vasco" → x, sem autor', () => {
    expect(matchFonte('X Estagiário do Vasco', ALLOW)).toMatchObject({
      vehicle: 'x',
      displayName: 'X',
      author: null,
    });
  });

  it('Lance, UOL e Gazeta casam pelo nome', () => {
    expect(matchFonte('Lance!', ALLOW)).toMatchObject({ vehicle: 'lance', displayName: 'Lance!' });
    expect(matchFonte('UOL Esporte', ALLOW)).toMatchObject({ vehicle: 'uol', displayName: 'UOL' });
    expect(matchFonte('Gazeta Esportiva', ALLOW)).toMatchObject({
      vehicle: 'gazeta',
      displayName: 'Gazeta Esportiva',
    });
  });

  it('fora da allow-list → NULL (descarta)', () => {
    expect(matchFonte('NETVASCO', ALLOW)).toBeNull();
    expect(matchFonte('Instagram NewsColina', ALLOW)).toBeNull();
    expect(matchFonte('Youtube CRVG TV', ALLOW)).toBeNull();
    expect(matchFonte('VDG-Cast', ALLOW)).toBeNull();
    expect(matchFonte('Site oficial do Vasco', ALLOW)).toBeNull();
    // Jogada10 é fonte direta do Vasco News, mas NÃO está na
    // allow-list do Netvasco (só GE, X, Lance, UOL, Gazeta).
    expect(matchFonte('Jogada10', ALLOW)).toBeNull();
    expect(matchFonte('FFSERJ', ALLOW)).toBeNull();
  });

  it('allow-list é respeitada: "ge" fora da lista não casa', () => {
    expect(matchFonte('ge', ['x'])).toBeNull();
    expect(matchFonte('X oficial do Vasco', ['ge'])).toBeNull();
  });
});

describe('decideFonte', () => {
  it('admite GE e X, rejeita o resto e a ausência de marcador', () => {
    const ge = decideFonte('Texto...<BR><BR>Fonte: ge', ALLOW);
    expect(ge).toMatchObject({ admitted: true, vehicle: 'ge', raw: 'ge' });
    const x = decideFonte(
      'Texto...<BR><BR>Fonte: X do jornalista Gustavo Cunha/Colina 1927',
      ALLOW,
    );
    expect(x).toMatchObject({
      admitted: true,
      vehicle: 'x',
      author: 'Gustavo Cunha',
      raw: 'X do jornalista Gustavo Cunha/Colina 1927',
    });
    expect(decideFonte('Texto...<BR><BR>Fonte: NETVASCO', ALLOW).admitted).toBe(false);
    expect(decideFonte('Texto sem marcador.', ALLOW)).toMatchObject({
      admitted: false,
      raw: null,
    });
  });
});
