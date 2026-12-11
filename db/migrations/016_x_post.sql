-- Vasco News — vídeo do X na notícia (questão de Marlon, 2026-12-11).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- O problema: notícia cuja fonte primária é o X (via Netvasco,
-- migration 010) não vinha com o vídeo. Reproduzido em produção em
-- 2026-12-11: artigo e5d965ac ("Vencedora do 'Revela Vasco', Maria
-- Fernanda Gondim manda recado para a torcida; assista", Fonte: X
-- oficial do Vasco) — o post original tem vídeo
-- (x.com/VascodaGama/status/2131176432147783788/video/1), mas a API
-- devolvia image_url NULL, nenhum campo de vídeo/embed, e o
-- full_text só com o resíduo quebrado do embed. Causa: o corpo do
-- item RSS traz o embed oficial do X (blockquote.twitter-tweet com
-- os links do status), mas nenhum campo do modelo guardava a
-- referência ao post — articles só tinha image_url + full_text
-- (texto puro via Readability, sem player).
--
-- A correção NÃO baixa nem hospeda vídeo de terceiros (regra do
-- projeto): guarda só a REFERÊNCIA ao post original para o front
-- exibir pelo embed oficial do X (blockquote.twitter-tweet +
-- widgets.js; o player é do X, servido pelo X):
--
-- - x_post_url: URL canônica do post
--   (https://x.com/<handle>/status/<id>), extraída do corpo do item
--   RSS na ingestão (src/ingest/x-post.ts, via applyFonteFilter —
--   só quando a fonte primária é "x"). NULL nas demais fontes e
--   quando o corpo não traz link de status (nunca inventado).
-- - x_has_video: true quando o corpo traz link
--   /status/<id>/video/<n> desse post (post com foto traz
--   /photo/<n>; só texto, apenas o link do status).
--
-- Backfill: artigos X já gravados ganham a referência a partir do
-- `raw` do item RSS já armazenado (articles.raw), sem refetch e sem
-- tocar em produção por fora da migration. Mesma regra da ingestão:
-- post com vídeo vence; sem vídeo, vale o último status do corpo.
-- Só preenche quem está com x_post_url NULL (idempotente; não
-- sobrescreve referência já gravada pela ingestão).

ALTER TABLE articles ADD COLUMN IF NOT EXISTS x_post_url TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS x_has_video BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN articles.x_post_url IS 'URL canonica do post original do X (https://x.com/<handle>/status/<id>), so para artigos com primary_source = ''x'' (migration 016). Referencia para o embed oficial do X no front — o video NUNCA e baixado nem hospedado. NULL nas demais fontes ou quando o corpo do item nao traz link de status.';
COMMENT ON COLUMN articles.x_has_video IS 'true quando o post do X referenciado em x_post_url tem video (link /status/<id>/video/<n> no corpo do item RSS). false nos demais casos.';

-- Backfill a partir do raw já gravado (só fonte primária X, só quem
-- ainda não tem a referência).
WITH candidatos AS (
  SELECT
    a.id,
    coalesce(a.raw ->> 'content', '') || ' ' ||
    coalesce(a.raw ->> 'contentEncoded', '') || ' ' ||
    coalesce(a.raw ->> 'contentSnippet', '') AS body
  FROM articles a
  WHERE a.primary_source = 'x'
    AND a.x_post_url IS NULL
),
extraido AS (
  SELECT
    c.id,
    -- Post com vídeo vence (último link /video/<n> do corpo).
    (SELECT m FROM regexp_matches(
       c.body,
       'https?://(?:www\.)?(?:x|twitter)\.com/([A-Za-z0-9_]{1,15})/status/([0-9]+)/video/[0-9]+',
       'gi'
     ) WITH ORDINALITY AS t(m, ord) ORDER BY ord DESC LIMIT 1) AS video_match,
    -- Sem vídeo: último link de status do corpo (regra do último
    -- "Fonte:", src/ingest/fonte.ts).
    (SELECT m FROM regexp_matches(
       c.body,
       'https?://(?:www\.)?(?:x|twitter)\.com/([A-Za-z0-9_]{1,15})/status/([0-9]+)',
       'gi'
     ) WITH ORDINALITY AS t(m, ord) ORDER BY ord DESC LIMIT 1) AS any_match
  FROM candidatos c
)
UPDATE articles a
   SET x_post_url = 'https://x.com/' || (coalesce(e.video_match, e.any_match))[1]
                    || '/status/' || (coalesce(e.video_match, e.any_match))[2],
       x_has_video = e.video_match IS NOT NULL
  FROM extraido e
 WHERE a.id = e.id
   AND coalesce(e.video_match, e.any_match) IS NOT NULL
   AND a.x_post_url IS NULL;
