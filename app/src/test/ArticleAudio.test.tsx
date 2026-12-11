import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ArticleAudio } from '../components/ArticleAudio';
import {
  GREETING,
  pickPortugueseVoice,
  splitIntoChunks,
} from '../lib/speech';

class FakeUtterance {
  text: string;
  lang = '';
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

const ptVoice = {
  name: 'Google português do Brasil',
  lang: 'pt-BR',
  default: false,
  voiceURI: 'google-pt-br',
  localService: false,
} as SpeechSynthesisVoice;

function stubSpeech(voices: SpeechSynthesisVoice[] = [ptVoice]) {
  const synth = {
    speak: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
    getVoices: vi.fn(() => voices),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  return synth;
}

function spoken(synth: ReturnType<typeof stubSpeech>, i: number) {
  return synth.speak.mock.calls[i][0] as FakeUtterance;
}

const TITLE = 'Vasco vence e sobe na tabela';
const TEXT =
  'O Vasco venceu por dois a zero na noite desta quinta-feira. ' +
  'Os gols saíram no segundo tempo, para alegria da torcida.';

const ptVoice2 = {
  name: 'Microsoft Maria',
  lang: 'pt-BR',
  default: true,
  voiceURI: 'maria-pt-br',
  localService: true,
} as SpeechSynthesisVoice;

describe('ArticleAudio — leitura da matéria', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('ouvir começa com a saudação, depois título e texto, em pt-BR', () => {
    const synth = stubSpeech();
    render(<ArticleAudio title={TITLE} text={TEXT} />);

    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));

    const first = spoken(synth, 0);
    expect(first.text).toBe(GREETING);
    expect(first.lang).toBe('pt-BR');
    expect(first.rate).toBe(1);
    expect(first.voice).toBe(ptVoice);

    act(() => first.onend?.());
    expect(spoken(synth, 1).text).toBe(TITLE);

    act(() => spoken(synth, 1).onend?.());
    expect(spoken(synth, 2).text).toContain('O Vasco venceu');
  });

  it('pausar, continuar e parar controlam a leitura', () => {
    const synth = stubSpeech();
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));

    fireEvent.click(screen.getByRole('button', { name: /Pausar/ }));
    expect(synth.pause).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Continuar/ }));
    expect(synth.resume).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Parar/ }));
    expect(synth.cancel).toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: /Ouvir matéria/ }),
    ).toBeInTheDocument();
  });

  it('velocidade 1.5x e 2x reinicia o trecho atual sem perder o lugar', () => {
    const synth = stubSpeech();
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));
    act(() => spoken(synth, 0).onend?.()); // agora no título

    fireEvent.click(screen.getByRole('button', { name: 'Velocidade 1.5x' }));
    const restarted = spoken(synth, synth.speak.mock.calls.length - 1);
    expect(restarted.text).toBe(TITLE);
    expect(restarted.rate).toBe(1.5);
    expect(
      screen.getByRole('button', { name: 'Velocidade 1.5x' }),
    ).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Velocidade 2x' }));
    const faster = spoken(synth, synth.speak.mock.calls.length - 1);
    expect(faster.text).toBe(TITLE);
    expect(faster.rate).toBe(2);
  });

  it('sair da matéria (desmontar) para a voz', () => {
    const synth = stubSpeech();
    const { unmount } = render(<ArticleAudio title={TITLE} text={TEXT} />);
    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));
    synth.cancel.mockClear();
    unmount();
    expect(synth.cancel).toHaveBeenCalled();
  });

  it('sem speechSynthesis mostra indisponível, sem quebrar', () => {
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    expect(
      screen.getByText('Áudio indisponível neste aparelho.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Ouvir matéria/ }),
    ).not.toBeInTheDocument();
  });

  it('com mais de uma voz em português mostra o seletor e usa a escolhida', () => {
    const synth = stubSpeech([ptVoice2, ptVoice]);
    render(<ArticleAudio title={TITLE} text={TEXT} />);

    const select = screen.getByLabelText('Voz da leitura');
    // Escolha automática: a voz Google vem primeiro.
    expect(select).toHaveValue('google-pt-br');

    fireEvent.change(select, { target: { value: 'maria-pt-br' } });
    expect(localStorage.getItem('vasco-news-voice-uri')).toBe('maria-pt-br');

    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));
    expect(spoken(synth, 0).voice).toBe(ptVoice2);
  });

  it('com uma voz só não mostra seletor', () => {
    stubSpeech([ptVoice]);
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    expect(screen.queryByLabelText('Voz da leitura')).not.toBeInTheDocument();
  });

  it('trocar a voz durante a leitura reinicia o trecho nela', () => {
    const synth = stubSpeech([ptVoice, ptVoice2]);
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    fireEvent.click(screen.getByRole('button', { name: /Ouvir matéria/ }));
    act(() => spoken(synth, 0).onend?.()); // agora no título

    fireEvent.change(screen.getByLabelText('Voz da leitura'), {
      target: { value: 'maria-pt-br' },
    });
    const restarted = spoken(synth, synth.speak.mock.calls.length - 1);
    expect(restarted.text).toBe(TITLE);
    expect(restarted.voice).toBe(ptVoice2);
  });

  it('sem voz em português mostra indisponível', () => {
    stubSpeech([
      {
        name: 'English US',
        lang: 'en-US',
        default: true,
        voiceURI: 'en',
        localService: true,
      } as SpeechSynthesisVoice,
    ]);
    render(<ArticleAudio title={TITLE} text={TEXT} />);
    expect(
      screen.getByText('Áudio indisponível neste aparelho.'),
    ).toBeInTheDocument();
  });
});

describe('lib/speech', () => {
  it('quebra texto longo em trechos curtos sem perder frases', () => {
    const sentence =
      'O time treinou forte durante toda a semana no centro de treinamento. ';
    const chunks = splitIntoChunks(sentence.repeat(10));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(180);
    }
    expect(chunks.join(' ')).toContain('centro de treinamento');
  });

  it('texto vazio não gera trechos', () => {
    expect(splitIntoChunks('   ')).toEqual([]);
  });

  it('escolhe a melhor voz pt-BR disponível', () => {
    const ptPt = {
      name: 'Português Portugal',
      lang: 'pt-PT',
      default: true,
    } as SpeechSynthesisVoice;
    const ptBrDefault = {
      name: 'Voz padrão',
      lang: 'pt-BR',
      default: true,
    } as SpeechSynthesisVoice;
    expect(pickPortugueseVoice([ptPt, ptBrDefault, ptVoice])).toBe(ptVoice);
    expect(pickPortugueseVoice([ptPt, ptBrDefault])).toBe(ptBrDefault);
    expect(pickPortugueseVoice([ptPt])).toBe(ptPt);
    expect(pickPortugueseVoice([])).toBeNull();
  });
});
