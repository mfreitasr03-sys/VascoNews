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
 * Link do botão do Sócio Torcedor — site oficial confirmado por Marlon
 * em 2026-12-09: https://sociogigante.com/
 */
export const SOCIO_LINK = 'https://sociogigante.com/';

export const SPONSORS: Sponsor[] = [
  {
    id: 'socio-torcedor',
    title: 'SEJA SÓCIO',
    titleAccent: 'GIGANTE',
    subtitle: 'Faça parte do time fora de campo',
    ctaLabel: 'QUERO SER SÓCIO',
    ctaLink: SOCIO_LINK,
  },
];

export function isSponsorActive(sponsor: Sponsor, now: Date = new Date()): boolean {
  if (sponsor.startsAt && now < new Date(sponsor.startsAt)) return false;
  if (sponsor.endsAt && now > new Date(sponsor.endsAt)) return false;
  return true;
}

/** Patrocinadores ativos, na ordem da lista (ordem = prioridade). */
export function getActiveSponsors(
  sponsors: Sponsor[] = SPONSORS,
  now: Date = new Date(),
): Sponsor[] {
  return sponsors.filter((s) => isSponsorActive(s, now));
}

/** Primeiro patrocinador ativo da lista (ordem = prioridade). */
export function getActiveSponsor(
  sponsors: Sponsor[] = SPONSORS,
  now: Date = new Date(),
): Sponsor | null {
  return sponsors.find((s) => isSponsorActive(s, now)) ?? null;
}

/**
 * N-ésimo patrocinador ativo (0 = primeiro). null quando não há.
 * Usado pelo segundo espaço de publicidade da home (3.6e).
 */
export function getActiveSponsorAt(
  index: number,
  sponsors: Sponsor[] = SPONSORS,
  now: Date = new Date(),
): Sponsor | null {
  return getActiveSponsors(sponsors, now)[index] ?? null;
}
