// Limpeza de resíduo de coleta na exibição da matéria completa.
//
// Algumas fontes colam no fim do texto um bloco de links relacionados que,
// sem os links, vira lixo visível — exemplo real visto pelo Marlon:
//   "Veja também 19h37 17h14 17h06 16h54 16h49 15h56 15h25 15h19 15h09 14h57"
//
// Esta é a barreira na exibição (a limpeza na coleta é follow-up do
// backend): remove blocos desse tipo sem apagar texto legítimo. Na dúvida,
// preserva — um parágrafo de verdade que apenas mencione "veja também"
// no meio de uma frase continua inteiro. O áudio lê o mesmo texto limpo.

const TIME_TOKEN = /\b\d{1,2}h\d{2}\b|\b\d{1,2}:\d{2}\b/g;
const RELATED_HEADING = /^(veja|leia)\s+também\b[:\s—-]*/i;

function countTimes(text: string): number {
  return text.match(TIME_TOKEN)?.length ?? 0;
}

function wordsOutsideTimes(text: string): string[] {
  return text
    .replace(TIME_TOKEN, ' ')
    .split(/[^A-Za-zÀ-ÖØ-öø-ÿ]+/)
    .filter((w) => w.length > 0);
}

/** Um trecho é resíduo de links relacionados quando começa com
 * "Veja/Leia também" e o resto é lista de horários (com ou sem títulos
 * colados), ou quando é só uma lista de horários. */
function isResidue(text: string): boolean {
  const trimmed = text.trim();
  const times = countTimes(trimmed);
  const heading = RELATED_HEADING.exec(trimmed);
  if (heading) {
    const rest = trimmed.slice(heading[0].length);
    // "Veja também" sozinho é o título do bloco de relacionados.
    if (rest.trim().length === 0) return true;
    // Com 3+ horários é lista de relacionados, mesmo com títulos colados.
    if (times >= 3) return true;
    // Com poucos horários e quase nenhuma palavra, também é resíduo.
    if (times >= 1 && wordsOutsideTimes(rest).length <= 3) return true;
    return false;
  }
  // "Leia Mais:" + títulos relacionados colados (variante vista em matéria
  // da CNN): os títulos vêm sem espaço entre eles ("1978CBF divulga..."),
  // sinal que texto legítimo não tem. Sem esse sinal, preserva.
  const leiaMais = /^leia\s+mais\s*:\s*/i.exec(trimmed);
  if (leiaMais) {
    const rest = trimmed.slice(leiaMais[0].length);
    const glued = rest.match(/[a-zà-ÿ0-9][A-ZÀ-Þ]/g)?.length ?? 0;
    if (glued >= 1) return true;
  }
  // Linha só de horários (sem título): resíduo quando os horários dominam.
  if (times >= 3 && wordsOutsideTimes(trimmed).length <= 2) return true;
  return false;
}

/** Remove o resíduo colado no fim de um parágrafo legítimo:
 * "... texto da matéria. Veja também 19h37 17h14 ..." */
function stripResidueSuffix(paragraph: string): string {
  const match = /\b(veja|leia)\s+também\b/i.exec(paragraph);
  if (!match || match.index === 0) return paragraph;
  const suffix = paragraph.slice(match.index);
  if (!isResidue(suffix)) return paragraph;
  return paragraph.slice(0, match.index).trimEnd();
}

export function cleanArticleText(text: string): string {
  return text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .filter((p) => !isResidue(p))
    .map(stripResidueSuffix)
    .filter((p) => p.length > 0)
    .join('\n\n');
}
