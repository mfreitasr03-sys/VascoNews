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

// Vozes em português do aparelho, ordenadas para o seletor: pt-BR
// antes de pt genérico; dentro do grupo, a voz "Google"
// (Android/Chrome) primeiro, depois a marcada como padrão, depois por
// nome. A primeira da lista é a escolha automática.
export function listPortugueseVoices(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice[] {
  const rank = (v: SpeechSynthesisVoice): number => {
    let score = v.lang.toLowerCase().startsWith('pt-br') ? 0 : 100;
    if (!/google/i.test(v.name)) score += 10;
    if (!v.default) score += 1;
    return score;
  };
  return voices
    .filter((v) => v.lang?.toLowerCase().startsWith('pt'))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

// Melhor voz em português do aparelho (escolha automática quando a
// pessoa ainda não escolheu no seletor).
export function pickPortugueseVoice(
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | null {
  return listPortugueseVoices(voices)[0] ?? null;
}

export function speechAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.SpeechSynthesisUtterance === 'function'
  );
}
