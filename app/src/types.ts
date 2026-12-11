// Tipos espelhando o contrato da API (src/server.ts, Etapas 1, 2 e 3.7).
// O feed NUNCA recebe corpo completo de matéria: só título, trecho curto,
// miniatura, fonte, data e link original. O texto completo só vem no
// detalhe (GET /articles/:id → PublicArticleDetail, Etapa 3.8) e só quando
// o backend coletou (republicado_integral).

export interface SourceRef {
  slug: string;
  name: string;
}

export interface CategoryRef {
  slug: string;
  name: string;
}

// Referência ao post do X quando a fonte primária é o X (backend
// PR #47): o front renderiza o embed oficial a partir da URL — nunca
// baixa nem hospeda o vídeo. Sem referência, a chave não vem na API.
export interface XPostRef {
  url: string;
  has_video: boolean;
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
  x_post?: XPostRef | null;
}

// Detalhe de um artigo (GET /articles/:id, Etapa 3.8). Os campos de texto
// completo só vêm preenchidos quando o backend coletou a matéria integral
// (republicado_integral=true); sem eles, o app mostra o trecho + link,
// como antes. republication_basis é metadado do backend e não é exibido.
export interface PublicArticleDetail extends PublicArticle {
  full_text?: string | null;
  original_author?: string | null;
  republication_basis?: string | null;
  republicado_integral?: boolean;
}

export interface ClusterMember {
  id: string;
  title: string;
  url: string;
  published_at: string | null;
  relevance_score: number;
  source: SourceRef;
  x_post?: XPostRef | null;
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

// Etapa 3.7 — vídeos: espelha toPublicVideo (src/server.ts).
// O app NUNCA baixa nem hospeda vídeo: só o embed oficial (embed_url)
// e o link original (url), sempre com o nome do canal.
export interface VideoChannelRef {
  slug: string;
  name: string;
  channel_id: string;
}

export interface PublicVideo {
  id: string;
  video_id: string;
  title: string;
  description: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  published_at: string | null;
  is_live: boolean | null;
  embed_allowed: boolean | null;
  url: string;
  embed_url: string;
  channel: VideoChannelRef;
  category: CategoryRef | null;
  relevance_score?: number;
  disclaimer?: string;
}

export interface VideosResponse {
  videos: PublicVideo[];
  next_cursor: string | null;
}

// Canais da Etapa 3.7 — os mesmos de config/youtube.channels.json
// (nomes + channel_id enviados por Marlon e verificados; nenhum
// inventado). Não há endpoint de canais no backend: o filtro da aba
// de Vídeos usa esta lista fixa, como o FeedPage usa FALLBACK_CATEGORIES.
export const VIDEO_CHANNELS: VideoChannelRef[] = [
  { slug: 'canal-do-pedrosa', name: 'Canal do Pedrosa', channel_id: 'UCYso1FunnN8smnrhdcqpWbQ' },
  { slug: 'vasco-tv', name: 'Vasco TV', channel_id: 'UCZD5qcen7lbLPFTjfvdLFcw' },
  { slug: 'fanatico-vascaino', name: 'Fanático Vascaíno', channel_id: 'UCmfCqii97QZdcQ6d5qyz4GA' },
  { slug: 'mario-coelho-vasco', name: 'Mario Coelho Vasco', channel_id: 'UCUzrTcQHWjvIF_XYTstdlbw' },
];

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
