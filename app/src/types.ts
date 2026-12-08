// Tipos espelhando o contrato da API (src/server.ts, Etapas 1 e 2).
// O app NUNCA recebe corpo completo de matéria: só título, trecho curto,
// miniatura, fonte, data e link original.

export interface SourceRef {
  slug: string;
  name: string;
}

export interface CategoryRef {
  slug: string;
  name: string;
}

export interface PublicArticle {
  id: string;
  title: string;
  excerpt: string;
  image_url: string | null;
  published_at: string | null;
  url: string;
  source: SourceRef;
  category: CategoryRef | null;
  disclaimer?: string;
  relevance_score?: number;
}

export interface ClusterMember {
  id: string;
  title: string;
  url: string;
  published_at: string | null;
  relevance_score: number;
  source: SourceRef;
}

export interface ClusterMemberDetail extends ClusterMember {
  excerpt: string;
  image_url: string | null;
  category: CategoryRef | null;
}

export interface ClusterCard {
  id: string;
  title: string;
  summary: string | null;
  relevance: number;
  primary_category: string | null;
  published_at: string | null;
  representative: (PublicArticle & { relevance_score: number }) | null;
  sources: SourceRef[];
  articles: ClusterMember[];
}

export interface ClusterDetail extends Omit<ClusterCard, 'articles'> {
  articles: ClusterMemberDetail[];
}

export interface FeedResponse {
  clusters: ClusterCard[];
  next_cursor: string | null;
}

export interface ArticlesResponse {
  articles: PublicArticle[];
  next_cursor: string | null;
}

export interface SourceInfo {
  slug: string;
  name: string;
  type: string;
  site_url: string;
  active: boolean;
}

export interface CategoryInfo {
  slug: string;
  name: string;
}

export const ALERT_TOPICS = [
  'jogo',
  'mercado-da-bola',
  'base',
  'saf',
  'bastidores',
] as const;

export type AlertTopic = (typeof ALERT_TOPICS)[number];

export const CATEGORY_LABELS: Record<string, string> = {
  jogo: 'Jogo',
  'mercado-da-bola': 'Mercado da bola',
  base: 'Base',
  saf: 'SAF',
  bastidores: 'Bastidores',
  torcida: 'Torcida',
  outros: 'Outros',
};

export function categoryLabel(slug: string | null | undefined): string {
  if (!slug) return 'Outros';
  return CATEGORY_LABELS[slug] ?? slug;
}
