import { describe, expect, it } from 'vitest';
import { cleanArticleText } from '../lib/cleanText';

describe('cleanArticleText', () => {
  it('remove o resíduo real visto pelo Marlon (Veja também + horários)', () => {
    const text =
      'O Vasco venceu o clássico por 2 a 0 em São Januário.\n\n' +
      'Veja também 19h37 17h14 17h06 16h54 16h49 15h56 15h25 15h19 15h09 14h57';
    expect(cleanArticleText(text)).toBe(
      'O Vasco venceu o clássico por 2 a 0 em São Januário.',
    );
  });

  it('remove variante com dois-pontos e horários com dois-pontos', () => {
    const text =
      'Texto da matéria.\n\nVeja também: 19:37 17:14 17:06 16:54';
    expect(cleanArticleText(text)).toBe('Texto da matéria.');
  });

  it('remove linha só de horários', () => {
    const text = 'Texto da matéria.\n\n19h37 17h14 17h06 16h54';
    expect(cleanArticleText(text)).toBe('Texto da matéria.');
  });

  it('remove o título "Veja também" sozinho e os horários seguintes', () => {
    const text = 'Texto da matéria.\n\nVeja também\n\n19h37 17h14 17h06';
    expect(cleanArticleText(text)).toBe('Texto da matéria.');
  });

  it('remove resíduo com títulos relacionados colados aos horários', () => {
    const text =
      'Texto da matéria.\n\n' +
      'Veja também Vasco anuncia reforço 19h37 Torcida lota São Januário 17h14 Mercado da bola 17h06';
    expect(cleanArticleText(text)).toBe('Texto da matéria.');
  });

  it('remove o resíduo colado no fim de um parágrafo legítimo', () => {
    const text =
      'O gol saiu aos 38 minutos do segundo tempo. Veja também 19h37 17h14 17h06 16h54';
    expect(cleanArticleText(text)).toBe(
      'O gol saiu aos 38 minutos do segundo tempo.',
    );
  });

  it('preserva texto legítimo que menciona "veja também" numa frase', () => {
    const text =
      'No vídeo do treino, veja também a jogada ensaiada que o técnico testou na véspera do jogo.';
    expect(cleanArticleText(text)).toBe(text);
  });

  it('preserva parágrafo que começa com "Veja também" mas é texto de verdade', () => {
    const text =
      'Veja também como foi a festa da torcida na arquibancada, com bandeiras e mosaico na entrada do time.';
    expect(cleanArticleText(text)).toBe(text);
  });

  it('preserva horários legítimos dentro da matéria', () => {
    const text =
      'O jogo começa às 19h30, com abertura dos portões às 17h30 e coletiva marcada para as 21h45.';
    expect(cleanArticleText(text)).toBe(text);
  });

  it('remove o bloco "Leia Mais:" com títulos colados (exemplo real da CNN)', () => {
    const text =
      'Paralelamente, o Athletico-PR fez proposta pelo jogador.\n' +
      'Leia Mais:Morre Paulinho Massariol, ex-Vasco e artilheiro do Brasileirão de 1978CBF divulga, e árbitro mantém expulsão de zagueiro sem ver todas as imagensVasco monitora situação de Marcos Antônio, do São Paulo\n' +
      'Além disso, o cenário contratual favorece uma transferência imediata.';
    expect(cleanArticleText(text)).toBe(
      'Paralelamente, o Athletico-PR fez proposta pelo jogador.\n\n' +
        'Além disso, o cenário contratual favorece uma transferência imediata.',
    );
  });

  it('preserva "Leia mais" legítimo, sem títulos colados', () => {
    const text =
      'Leia mais: o Vasco volta a treinar na segunda-feira, em São Januário, com portões fechados para a imprensa.';
    expect(cleanArticleText(text)).toBe(text);
  });

  it('não altera matéria sem resíduo', () => {
    const text = 'Primeiro parágrafo.\n\nSegundo parágrafo, com detalhes.';
    expect(cleanArticleText(text)).toBe(text);
  });
});
