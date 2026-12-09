// Patrocinadores do Vasco News (3.6d).
// O hero do feed é o espaço de patrocínio do app: o patrocinador ativo
// aparece no topo do feed; trocar de anunciante é só editar esta lista,
// sem mexer em componente nenhum. Sem pop-up, sem vídeo automático e sem
// rastreamento — o clique só abre o link do patrocinador em nova aba.

export interface Sponsor {
  id: string;
  /** Título grande, em caixa alta. */
  title: string;
  /** Palavra do título em destaque (vermelho vivo). Opcional. */
  titleAccent?: string;
  /** Subtítulo curto. */
  subtitle: string;
  /** Texto do botão de ação. */
  ctaLabel: string;
  /** Link do botão. */
  ctaLink: string;
  /** Imagem do anunciante (opcional). */
  imageUrl?: string;
  /** Início da veiculação (ISO). Sem valor = sempre ativo. */
  startsAt?: string;
  /** Fim da veiculação (ISO). Sem valor = sem fim. */
  endsAt?: string;
}

/**
 * Link do botão do Sócio Torcedor — PENDENTE de confirmação de Marlon.
 * NÃO inventar a URL oficial: enquanto o link for este placeholder, o
 * botão aparece desativado (ver SponsorBanner). Preencher aqui quando o
 * endereço real for confirmado.
 */
export const TODO_SOCIO_LINK = 'TODO_SOCIO_LINK';

export const SPONSORS: Sponsor[] = [
  {
    id: 'socio-torcedor',
    title: 'SEJA SÓCIO',
    titleAccent: 'GIGANTE',
    subtitle: 'Faça parte do time fora de campo',
    ctaLabel: 'QUERO SER SÓCIO',
    ctaLink: TODO_SOCIO_LINK,
  },
];

export function isSponsorActive(sponsor: Sponsor, now: Date = new Date()): boolean {
  if (sponsor.startsAt && now < new Date(sponsor.startsAt)) return false;
  if (sponsor.endsAt && now > new Date(sponsor.endsAt)) return false;
  return true;
}

/** Primeiro patrocinador ativo da lista (ordem = prioridade). */
export function getActiveSponsor(
  sponsors: Sponsor[] = SPONSORS,
  now: Date = new Date(),
): Sponsor | null {
  return sponsors.find((s) => isSponsorActive(s, now)) ?? null;
}
