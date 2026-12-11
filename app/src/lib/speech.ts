// Áudio da matéria (Web Speech API, voz do aparelho, sem backend):
// utilidades puras de quebra de texto e escolha de voz pt-BR.
//
// Texto longo em uma utterance só é cortado no meio por alguns
// navegadores (limite conhecido do speechSynthesis). Por isso a leitura
// é quebrada em trechos curtos — frases agrupadas até ~180 caracteres —
// e falada trecho a trecho. É também o que permite trocar a velocidade
// sem perder o lugar: reinicia do trecho atual.

export const GREETING = 'Fala, Vascaíno!';

const MAX_CHUNK = 180;

function splitSentences(text: string): string[] {
  const matches = text.match(/[^.!?…]+[.!?…]+["'”’)\]]*\s*/g);
  if (!matches) return [text];
  const rest = text.slice(matches.join('').length).trim();
  const sentences = matches.map((s) => s.trim()).filter(Boolean);
  if (rest) sentences.push(rest);
  return sentences;
}

function hardSplit(sentence: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (const word of sentence.split(/\s+/)) {
    if (current && current.length + 1 + word.length > MAX_CHUNK) {
      parts.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export function splitIntoChunks(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const chunks: string[] = [];
  let current = '';
  for (const sentence of splitSentences(clean)) {
    const pieces =
      sentence.length > MAX_CHUNK ? hardSplit(sentence) : [sentence];
    for (const piece of pieces) {
      if (current && current.length + 1 + piece.length > MAX_CHUNK) {
        chunks.push(current);
        current = piece;
      } else {
        current = current ? `${current} ${piece}` : piece;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// Melhor voz em português do aparelho: pt-BR antes de pt genérico;
// entre as pt-BR, a voz "Google" (Android/Chrome) costuma ser a mais
// natural; depois a marcada como padrão; depois a primeira.
export function pickPortugueseVoice(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | null {
  const portuguese = voices.filter((v) =>
    v.lang?.toLowerCase().startsWith('pt'),
  );
  if (portuguese.length === 0) return null;
  const brazilian = portuguese.filter((v) =>
    v.lang.toLowerCase().startsWith('pt-br'),
  );
  const pool = brazilian.length > 0 ? brazilian : portuguese;
  return (
    pool.find((v) => /google/i.test(v.name)) ??
    pool.find((v) => v.default) ??
    pool[0]
  );
}

export function speechAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.SpeechSynthesisUtterance === 'function'
  );
}
