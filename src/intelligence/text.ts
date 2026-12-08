// text.ts — limpeza de texto para pontuação (não altera o que está no banco).
//
// Feeds WordPress (ex.: vasco-noticias) acrescentam ao trecho o sufixo
// "O post <título> apareceu primeiro em <site>.". Esse sufixo REPETE o
// título dentro do trecho: sem removê-lo, as palavras-chave do título seriam
// contadas duas vezes (e "Vasco Notícias" daria sinal de "vasco" no trecho
// até para matéria que não é sobre o Vasco). A limpeza só afeta a pontuação,
// o resumo e o que vai para o LLM — o trecho armazenado não muda.

const BOILERPLATE_SUFFIX =
  /\s*O post\b.+?\bapareceu primeiro em\b[^.]+?\.\s*$/;

/** Remove o sufixo "O post ... apareceu primeiro em ..." do fim do texto. */
export function stripFeedBoilerplate(text: string): string {
  return text.replace(BOILERPLATE_SUFFIX, '').trim();
}

/** Texto pronto para pontuação: trecho limpo (título não tem o sufixo). */
export function cleanForScoring(title: string, excerpt: string): {
  title: string;
  excerpt: string;
} {
  return { title: title.trim(), excerpt: stripFeedBoilerplate(excerpt) };
}
