import { Disclaimer } from '../components/Disclaimer';

// FAQ — texto final aprovado por Marlon em 2026-12-09 (docs/FAQ.md, PR #18).
// Transcrição fiel: nenhuma pergunta ou resposta foi reescrita ou resumida.
// A pergunta 5 cita "canais oficiais" sem inventar nenhum endereço: o canal
// real de contato para retiradas ainda não foi definido (pendência do Marlon,
// registrada em docs/FAQ.md e docs/POLITICA-EDITORIAL.md).
export const EDITORIAL_POLICY_URL =
  'https://github.com/mfreitasr03-sys/VascoNews/blob/main/docs/POLITICA-EDITORIAL.md';

const FAQ_ITEMS: { question: string; answer: string; note?: string }[] = [
  {
    question: 'O Vasco News produz todas as notícias que publica?',
    answer:
      'Não. O Vasco News trabalha com curadoria de informações de diferentes veículos, jornalistas e canais que cobrem o Vasco da Gama. Nosso objetivo é centralizar informações relevantes e facilitar o acompanhamento do torcedor.',
  },
  {
    question: 'O Vasco News pode republicar matérias completas de outros sites?',
    answer:
      'Sim, sempre identificamos a origem do conteúdo e, quando disponível, seu autor.',
  },
  {
    question: 'Como o Vasco News identifica a origem das notícias?',
    answer:
      'As publicações de terceiros apresentam identificação do veículo ou canal de origem, preservando a atribuição do conteúdo.',
  },
  {
    question: 'E se um veículo ou autor solicitar a retirada de uma notícia?',
    answer:
      'O Vasco News respeita os direitos dos veículos e autores originais. Caso a origem da publicação solicite a retirada de uma notícia republicada, providenciaremos sua remoção imediata do portal.',
  },
  {
    question: 'Como solicitar a retirada de uma publicação?',
    answer:
      'O interessado poderá entrar em contato pelos canais oficiais disponibilizados pelo Vasco News, informando a URL da publicação no portal e a origem do conteúdo.',
    note: 'Os canais oficiais de contato para retirada ainda não foram definidos.',
  },
];

export function FaqPage({ onBack }: { onBack: () => void }) {
  return (
    <div>
      <button type="button" className="btn" onClick={onBack}>
        ← Voltar
      </button>
      <Disclaimer />
      <h1 className="page-title">Perguntas frequentes</h1>
      {FAQ_ITEMS.map((item) => (
        <section key={item.question} className="settings-section">
          <h2>{item.question}</h2>
          <p className="page-note">{item.answer}</p>
          {item.note && <p className="page-note">{item.note}</p>}
        </section>
      ))}
      <section className="settings-section" aria-labelledby="faq-politica-titulo">
        <h2 id="faq-politica-titulo">Política editorial</h2>
        <p className="page-note">
          As regras completas de curadoria, republicação e retirada estão na
          política editorial do Vasco News.
        </p>
        <a
          className="btn"
          href={EDITORIAL_POLICY_URL}
          target="_blank"
          rel="noreferrer"
        >
          Política editorial e de republicação
        </a>
      </section>
    </div>
  );
}
