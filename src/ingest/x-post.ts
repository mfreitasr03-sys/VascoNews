// x-post.ts — referência ao post original do X em artigos cuja fonte
// primária é o X (via Netvasco, migration 010).
//
// O problema (levantado por Marlon em 2026-12-11): notícia do X
// reportada no portal não vinha com o vídeo. Reproduzido em produção
// no mesmo dia: o artigo e5d965ac ("Vencedora do 'Revela Vasco',
// Maria Fernanda Gondim manda recado para a torcida; assista",
// Fonte: X oficial do Vasco) tem vídeo no post original
// (x.com/VascodaGama/status/2131176432147783788/video/1), mas a API
// devolvia image_url NULL, nenhum campo de vídeo/embed, e o
// full_text só com o resíduo quebrado do embed
// ('.../video/1">pic.twitter.com/6Yl4r1hZpP').
//
// Onde o vídeo se perdia:
//   1. O corpo do item RSS do Netvasco traz o embed oficial do X
//      (<blockquote class="twitter-tweet"> com links para
//      x.com/<handle>/status/<id>/video/1 e para o status), mas
//      normalizeRssItem (src/ingest/rss.ts) só extrai título, trecho
//      (stripHtml), imagem (<img>) e autor — nenhum campo de
//      mídia/embed de artigo existia no modelo (articles só tinha
//      image_url + full_text).
//   2. A coleta de texto completo (src/ingest/fulltext.ts) extrai só
//      texto via Readability: o player some e sobra o resíduo.
//
// A correção NÃO baixa nem hospeda vídeo de terceiros (regra do
// projeto): guarda apenas a REFERÊNCIA ao post original
// (articles.x_post_url + x_has_video, migration 016), extraída do
// corpo do item RSS na ingestão, para o front exibir pelo embed
// oficial do X (blockquote.twitter-tweet + widgets.js) — o player é
// do X, servido pelo X. Ver docs/DECISOES.md.
//
// Como o vídeo é detectado: o embed de um post com vídeo traz um
// link x.com/<handle>/status/<id>/video/<n> (o link "pic.twitter.com"
// do blockquote); post com foto traz /photo/<n>; post só de texto,
// apenas o link do status (data). Sem link de status no corpo,
// devolve NULL — nunca inventa post.

export interface XPostRef {
  /** URL canônica do post: https://x.com/<handle>/status/<id>. */
  url: string;
  handle: string;
  statusId: string;
  /** true quando o corpo traz link /video/<n> desse post. */
  hasVideo: boolean;
}

const X_STATUS_RE =
  /https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(video|photo)\/\d+)?/gi;

/**
 * Extrai a referência ao post do X de um texto/HTML (corpo do item
 * RSS como veio, com ou sem tags — os links sobrevivem aos dois).
 *
 * Escolha quando há mais de um post no corpo (artigo com dois blocos
 * de mídia, um "Fonte:" por bloco — ver src/ingest/fonte.ts): um
 * post COM vídeo vence (é a mídia que o leitor quer ver); sem vídeo,
 * vale o ÚLTIMO status, alinhado à regra do último "Fonte:" (a
 * linha de crédito que fecha o corpo).
 */
export function extractXPost(text: string): XPostRef | null {
  if (!text) return null;
  let last: XPostRef | null = null;
  let video: XPostRef | null = null;
  for (const m of text.matchAll(X_STATUS_RE)) {
    const handle = m[1];
    const statusId = m[2];
    const ref: XPostRef = {
      url: `https://x.com/${handle}/status/${statusId}`,
      handle,
      statusId,
      hasVideo: (m[3] ?? '').toLowerCase() === 'video',
    };
    last = ref;
    if (ref.hasVideo) video = ref;
  }
  return video ?? last;
}

/**
 * Texto bruto (HTML quando houver) do corpo de um item RSS
 * normalizado, para extração de links. Diferente de
 * descriptionTextOf (fonte.ts), que prefere o snippet sem tags: aqui
 * o HTML vem primeiro porque é nele que os hrefs do embed vivem; o
 * snippet entra como último recurso (links como texto também casam).
 */
export function rawBodyOf(raw: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['content', 'contentEncoded', 'contentSnippet']) {
    const v = raw[key];
    if (typeof v === 'string' && v.trim()) parts.push(v);
  }
  return parts.join('\n');
}
