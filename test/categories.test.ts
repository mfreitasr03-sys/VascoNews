import { describe, it, expect } from 'vitest';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import { classifyCategories, scoreText } from '../src/intelligence/categories.js';

const fullCfg = loadIntelligenceConfig();
const cfg = fullCfg.categories;
// Caminho de produção: nomes do elenco para a regra de desempenho -> Jogo.
const squad = fullCfg.squad.squad;

function classify(title: string, excerpt = '', relevant = true) {
  return classifyCategories(title, excerpt, relevant, cfg, squad);
}

describe('classifyCategories', () => {
  it("'abre o jogo' (idioma) não conta como jogo; 'volta' decide mercado", () => {
    const r = classify(
      'Talles Magno abre o jogo sobre possível volta ao Vasco',
      'Atualmente no New York City, atacante afirma que está focado no clube norte-americano.',
    );
    expect(r.primary).toBe('mercado-da-bola');
    expect(r.scores.jogo).toBe(0);
  });

  it('artigo irrelevante sempre vai para outros, mesmo com palavra de jogo', () => {
    const r = classify(
      'Brasil perde para a Itália nos pênaltis e está eliminado do Mundial Sub-17',
      'O confronto terminou empatado e foi decidido nas penalidades.',
      false,
    );
    expect(r.primary).toBe('outros');
    expect(r.secondary).toEqual([]);
  });

  it('Supercopa Sub-20: jogo principal, base secundária', () => {
    const r = classify(
      'Data e horário: Vasco e Atlético-MG decidem a Supercopa do Brasil Sub-20',
      'Sonhando com vaga na Libertadores, o Vasco encara o Atlético-MG na sexta-feira, em São Januário.',
    );
    expect(r.primary).toBe('jogo');
    expect(r.secondary).toContain('base');
  });

  it('patrocinador perde para jogo quando a semifinal domina (limitação conhecida)', () => {
    // Documentado na verificação: sujeito (patrocínio) vs ocasião (semifinal).
    // As regras erram aqui; é um dos casos que o LLM deve arbitrar.
    const r = classify(
      'Vasco anuncia novo patrocinador para semifinal da Copa do Brasil contra o Palmeiras',
      'Brasilux Tintas terá sua marca exibida na camisa do Vasco nos dois confrontos da semifinal.',
    );
    expect(r.primary).toBe('jogo');
    expect(r.secondary).toContain('saf');
  });

  it('arquibancada em São Januário é torcida, não SAF', () => {
    const r = classify(
      'Entenda o projeto de arquibancada provisória em São Januário',
      'Enquanto a reforma não sai do papel, o Vasco planeja arquibancada provisória que aumentaria a capacidade do estádio para 30 mil.',
    );
    expect(r.primary).toBe('torcida');
  });

  it('empréstimo DIP com recuperação judicial é SAF', () => {
    const r = classify(
      'Justiça autoriza novo empréstimo de Lamacchia ao Vasco; veja valores',
      'A Justiça aprovou o repasse de um empréstimo na modalidade DIP, linha de crédito para companhias em recuperação judicial.',
    );
    expect(r.primary).toBe('saf');
  });

  it('sem palavra-chave de categoria, cai em outros', () => {
    const r = classify(
      'Ex-goleiro do Vasco vai disputar a Série C em 2027',
      'Aos 38 anos, jogador inicia um novo capítulo na carreira após passagem pelo Vasco em 2022.',
    );
    expect(r.primary).toBe('outros');
  });

  it('no máximo 2 secundárias', () => {
    const r = classify(
      'Vasco goleia o Botafogo e conquista a Copa Rio Sub-17',
      'Com gols de Diego Minete, Ariel e Guilherme Melo, a garotada do Vasco goleou o Botafogo por 4 a 1 na final.',
    );
    expect(r.primary).toBe('jogo');
    expect(r.secondary.length).toBeLessThanOrEqual(2);
  });
});

describe('scoreText (consumo de expressões)', () => {
  it("'abre o jogo' consome 'jogo'", () => {
    const counts = scoreText('abre o jogo sobre possivel volta', cfg.categories);
    expect(counts['bastidores']).toBe(1);
    expect(counts['jogo']).toBe(0);
  });

  it("'copa do brasil' conta uma vez, não conta 'brasil' solto", () => {
    const counts = scoreText('vice da copa do brasil', cfg.categories);
    expect(counts['jogo']).toBe(2); // copa do brasil + vice
  });
});
