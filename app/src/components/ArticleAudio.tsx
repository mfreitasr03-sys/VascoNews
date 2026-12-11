import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GREETING,
  listPortugueseVoices,
  pickPortugueseVoice,
  speechAvailable,
  splitIntoChunks,
} from '../lib/speech';

// Áudio da matéria: botão só no detalhe, com a matéria inteira aberta
// (decisão do Marlon, 2026-12-11). Voz grátis do aparelho via Web
// Speech API, em pt-BR, sempre começando com "Fala, Vascaíno!", depois
// título e texto. Sem autoplay, sem backend, sem serviço pago.
//
// Controles: ouvir, pausar, continuar, parar e velocidade 1x/1.5x/2x.
// Trocar a velocidade durante a leitura reinicia do trecho atual (a
// frase em andamento), sem perder o lugar na matéria. Sair da matéria
// (desmontar) para a voz — nada de leitura órfã tocando.

type AudioState = 'idle' | 'playing' | 'paused';

const RATES = [1, 1.5, 2] as const;

// Voz escolhida no seletor fica salva no aparelho. A qualidade da voz é
// a do sistema — o seletor só deixa escolher entre as vozes em
// português já instaladas (melhoria grátis; voz neural paga é evolução
// futura, quando houver receita).
const VOICE_STORAGE_KEY = 'vasco-news-voice-uri';

function loadSavedVoiceURI(): string | null {
  try {
    return window.localStorage.getItem(VOICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function voiceLabel(voice: SpeechSynthesisVoice): string {
  const name = voice.name.replace(/^google\s+/i, '').trim() || voice.name;
  return voice.lang.toLowerCase().startsWith('pt-br')
    ? name
    : `${name} (${voice.lang})`;
}

export function ArticleAudio({
  title,
  text,
}: {
  title?: string;
  text: string;
}) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [state, setState] = useState<AudioState>('idle');
  const [rate, setRate] = useState<number>(1);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceURI, setVoiceURI] = useState<string | null>(loadSavedVoiceURI);

  const chunksRef = useRef<string[]>([]);
  const indexRef = useRef(0);
  const rateRef = useRef(1);
  const voiceURIRef = useRef(voiceURI);
  const generationRef = useRef(0);

  // Disponibilidade: precisa de speechSynthesis E de uma voz em
  // português. As vozes carregam de forma assíncrona em alguns
  // navegadores (voiceschanged); sem voz pt-BR, mostra indisponível em
  // vez de ler português com voz de outro idioma.
  useEffect(() => {
    if (!speechAvailable()) {
      setAvailable(false);
      return;
    }
    const synth = window.speechSynthesis;
    const check = () => {
      const all = synth.getVoices();
      if (all.length === 0) return; // ainda carregando
      setVoices(listPortugueseVoices(all));
      setAvailable(pickPortugueseVoice(all) !== null);
    };
    check();
    synth.addEventListener?.('voiceschanged', check);
    const timer = window.setTimeout(() => {
      setAvailable((prev) => {
        if (prev !== null) return prev;
        const all = synth.getVoices();
        setVoices(listPortugueseVoices(all));
        return pickPortugueseVoice(all) !== null;
      });
    }, 1500);
    return () => {
      synth.removeEventListener?.('voiceschanged', check);
      window.clearTimeout(timer);
    };
  }, []);

  const speakFrom = useCallback((index: number) => {
    const synth = window.speechSynthesis;
    const generation = generationRef.current;
    const chunk = chunksRef.current[index];
    if (chunk === undefined) {
      setState('idle');
      indexRef.current = 0;
      return;
    }
    indexRef.current = index;
    const utterance = new SpeechSynthesisUtterance(chunk);
    utterance.lang = 'pt-BR';
    utterance.rate = rateRef.current;
    const all = synth.getVoices();
    const voice =
      all.find((v) => v.voiceURI === voiceURIRef.current) ??
      pickPortugueseVoice(all);
    if (voice) utterance.voice = voice;
    utterance.onend = () => {
      if (generationRef.current !== generation) return;
      speakFrom(index + 1);
    };
    utterance.onerror = (event) => {
      if (generationRef.current !== generation) return;
      // Cancelamento nosso (parar/trocar velocidade) não é erro.
      if (event.error === 'canceled' || event.error === 'interrupted') {
        return;
      }
      setState('idle');
      indexRef.current = 0;
    };
    synth.speak(utterance);
  }, []);

  const stop = useCallback(() => {
    generationRef.current += 1;
    if (speechAvailable()) window.speechSynthesis.cancel();
    setState('idle');
    indexRef.current = 0;
  }, []);

  // Sair da matéria/trocar de aba desmonta o detalhe: para a voz.
  useEffect(() => stop, [stop]);

  // Texto novo (outra matéria no mesmo componente): para a leitura.
  useEffect(() => {
    stop();
  }, [text, title, stop]);

  const play = () => {
    if (!speechAvailable()) return;
    generationRef.current += 1;
    window.speechSynthesis.cancel();
    chunksRef.current = [
      GREETING,
      ...(title ? splitIntoChunks(title) : []),
      ...splitIntoChunks(text),
    ];
    setState('playing');
    speakFrom(0);
  };

  const pause = () => {
    window.speechSynthesis.pause();
    setState('paused');
  };

  const resume = () => {
    window.speechSynthesis.resume();
    setState('playing');
  };

  const changeRate = (next: number) => {
    setRate(next);
    rateRef.current = next;
    if (state === 'idle') return;
    // Reinicia do trecho atual na nova velocidade, sem perder o lugar.
    generationRef.current += 1;
    window.speechSynthesis.cancel();
    speakFrom(indexRef.current);
    if (state === 'paused') window.speechSynthesis.pause();
  };

  const changeVoice = (uri: string) => {
    setVoiceURI(uri);
    voiceURIRef.current = uri;
    try {
      window.localStorage.setItem(VOICE_STORAGE_KEY, uri);
    } catch {
      // Sem persistência, vale só nesta leitura.
    }
    if (state === 'idle') return;
    // Trocar a voz durante a leitura reinicia o trecho atual nela.
    generationRef.current += 1;
    window.speechSynthesis.cancel();
    speakFrom(indexRef.current);
    if (state === 'paused') window.speechSynthesis.pause();
  };

  if (available === false) {
    return (
      <p className="article-full-note">Áudio indisponível neste aparelho.</p>
    );
  }
  if (available === null) return null;

  return (
    <div className="article-audio">
      <div className="article-audio-controls">
        {state === 'idle' ? (
          <button type="button" className="btn btn-ghost" onClick={play}>
            ▶ Ouvir matéria
          </button>
        ) : null}
        {state === 'playing' ? (
          <button type="button" className="btn btn-ghost" onClick={pause}>
            ❚❚ Pausar
          </button>
        ) : null}
        {state === 'paused' ? (
          <button type="button" className="btn btn-ghost" onClick={resume}>
            ▶ Continuar
          </button>
        ) : null}
        {state !== 'idle' ? (
          <button type="button" className="btn btn-ghost" onClick={stop}>
            ■ Parar
          </button>
        ) : null}
      </div>
      <div
        className="article-audio-rates"
        role="group"
        aria-label="Velocidade da leitura"
      >
        {RATES.map((r) => (
          <button
            key={r}
            type="button"
            className={`btn btn-ghost article-audio-rate ${
              rate === r ? 'active' : ''
            }`}
            aria-pressed={rate === r}
            aria-label={`Velocidade ${r}x`}
            onClick={() => changeRate(r)}
          >
            {r}x
          </button>
        ))}
      </div>
      {voices.length > 1 ? (
        <label className="article-audio-voice">
          Voz
          <select
            aria-label="Voz da leitura"
            value={
              voices.find((v) => v.voiceURI === voiceURI)?.voiceURI ??
              voices[0].voiceURI
            }
            onChange={(event) => changeVoice(event.target.value)}
          >
            {voices.map((voice) => (
              <option key={voice.voiceURI} value={voice.voiceURI}>
                {voiceLabel(voice)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
