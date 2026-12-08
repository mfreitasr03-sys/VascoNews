import { describe, it, expect } from 'vitest';
import { loadIntelligenceConfig } from '../src/intelligence/config.js';
import {
  scoreRelevance,
  isFeedVisible,
  contentHash,
  findPersons,
} from '../src/intelligence/relevance.js';

const cfg = loadIntelligenceConfig().relevance;

function score(title: string, excerpt = '', sourceSlug = '') {
  return scoreRelevance({ title, excerpt, sourceSlug }, cfg);
}

describe('scoreRelevance', () => {
  it("'Vasco' no titulo decide sozinho (>= 70)", () => {
    const r = score('Vasco vence o clássico por 2 a 0');
    expect(r.score).toBe(70);
    expect(r.ambiguous).toBe(false);
    expect(r.relevantByRules).toBe(true);
  });

  it("'São Januário' no titulo + 'Vasco' no trecho soma", () => {
    const r = score(
      'Entenda o projeto de arquibancada provisória em São Januário',
      'Enquanto a reforma não sai do papel, o Vasco da Gama planeja arquibancada provisória.',
    );
    expect(r.score).toBe(90);
    expect(r.ambiguous).toBe(false);
  });

  it('só o nome de um jogador no titulo é ambíguo (vai para o LLM)', () => {
    const r = score('Andrés Gómez marca dois gols e decide o jogo');
    expect(r.score).toBe(45);
    expect(r.ambiguous).toBe(true);
    expect(r.relevantByRules).toBe(false);
  });

  it("'Vasco' só no trecho é ambíguo (limite inferior da banda)", () => {
    const r = score(
      'Clube inglês estuda proposta astronômica por atacante',
      'O Nottingham Forest avalia oferecer 18 milhões de euros, mas o Vasco quer manter o jogador.',
    );
    expect(r.score).toBe(25);
    expect(r.ambiguous).toBe(true);
  });

  it('nome de jogador só no trecho não decide (abaixo da banda)', () => {
    const r = score(
      'Estêvão, Raphinha e mais: quem foram os melhores brasileiros na Europa?',
      'Raphinha, Matheus Cunha, Estêvão, Igor Thiago, Andrey Santos e Gabriel brilharam.',
    );
    expect(r.score).toBe(20);
    expect(r.ambiguous).toBe(false);
    expect(r.relevantByRules).toBe(false);
  });

  it("'Paulinho' sozinho (deputado) não casa com 'paulinho massariol'", () => {
    expect(findPersons('paulinho', cfg.signals.persons)).toEqual([]);
    expect(score('Anistia está superada, diz Paulinho', 'Relator da proposta na Câmara avalia a medida.').score).toBe(0);
  });

  it("'Thiago Silva' não casa com 'thiago mendes'", () => {
    expect(score('Thiago Silva conclui curso da Uefa e fica perto de virar treinador').score).toBe(0);
  });

  it("'Barboza' não está na config (ambíguo entre Vasco e Palmeiras)", () => {
    expect(score('Como conselho de Barboza influenciou em avião de luxo do Palmeiras').score).toBe(0);
  });

  it("'Jair' não está na config (colide com Jair Bolsonaro)", () => {
    expect(score('Flávio e Valdemar contrariam Eduardo e elogiam Nikolas').score).toBe(0);
  });

  it("matéria genérica de outro time pontua 0", () => {
    expect(score('Corinthians avança em negociação por André com o Napoli').score).toBe(0);
    expect(score('Palmeiras x Toluca: horário e onde assistir').score).toBe(0);
  });

  it('fonte dedicada soma pouco e nunca decide sozinha', () => {
    const r = score('Jogadas da rodada pelo Brasil', '', 'vasco-noticias');
    expect(r.score).toBe(15);
    expect(r.ambiguous).toBe(false);
  });

  it("sufixo 'O post ... apareceu primeiro em' não conta como sinal", () => {
    // Sem a limpeza, o sufixo daria +25 ("Vasco Notícias" no trecho).
    const r = score(
      'Loide Augusto recebe sondagens de dois clubes da Turquia',
      'Alanyaspor e Konyaspor demonstraram interesse no atacante. O post Loide Augusto recebe sondagens de dois clubes da Turquia apareceu primeiro em Vasco Notícias.',
    );
    expect(r.score).toBe(45);
    expect(r.signals).not.toContain('excerpt:vasco');
  });

  it('corte do feed: 49 oculto, 50 visível', () => {
    expect(isFeedVisible(49, cfg)).toBe(false);
    expect(isFeedVisible(50, cfg)).toBe(true);
  });

  it('contentHash é estável e muda com o trecho', () => {
    const a = contentHash('Título', 'Trecho');
    expect(contentHash('Título', 'Trecho')).toBe(a);
    expect(contentHash('Título', 'Outro trecho')).not.toBe(a);
    expect(contentHash('Título', 'Trecho. O post Título apareceu primeiro em Vasco Notícias.')).toBe(
      contentHash('Título', 'Trecho.'),
    );
  });
});
