-- Vasco News — dedup de vídeos por título (re-upload).
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez
-- (a segunda rodada não encontra mais pares e não apaga nada).
--
-- MOTIVO (observado de verdade em produção em 2026-12-09): o Canal do
-- Pedrosa publicou "A CONSTRUÇÃO DO VASCO PARA 2027" duas vezes com 17
-- min de diferença e video_ids diferentes (V2czhcK7pZo às 03:10:44Z e
-- 7aILLqsxpjQ às 03:27:54Z) — re-upload do canal. O dedup por video_id
-- (UNIQUE, migration 006) não pega re-upload, e o /videos mostrava o
-- mesmo título duas vezes seguidas. A guarda de ingestão em
-- src/ingest/youtube-rss.ts (storeVideo) bloqueia os próximos
-- re-uploads; esta migration limpa os que já estão no banco.
--
-- REGRA (a mesma da guarda, "primeiro vence"): mesmo canal + mesmo
-- título normalizado dentro de 72h — apaga o MAIS NOVO e mantém o
-- MAIS ANTIGO. Sem data nos dois (published_at NULL): mantém o de
-- created_at mais antigo. Um dos dois sem data e o outro com data:
-- nunca é duplicado (a janela não pode ser verificada).
--
-- A normalização em SQL espelha normalizeTitle (src/ingest/dedup.ts):
-- minúsculas, sem acento (translate cobre os acentos do português),
-- sem pontuação (vira espaço), espaços únicos, sem bordas. Não é
-- idêntica byte a byte ao NFD do JS para caracteres raros fora do
-- português (ex.: ø, ł), mas para os títulos reais dos canais é
-- equivalente — e o par conhecido tem os títulos idênticos byte a byte.
-- Vídeos apagados levam os scores junto (video_scores REFERENCES
-- videos(id) ON DELETE CASCADE, migration 006); o sobrevivente mantém
-- os próprios scores.
--
-- NÃO depende da migration 007 (PR #21, ainda aberta quando esta foi
-- criada): mexe só na tabela videos, que existe desde a 006.

WITH normed AS (
  SELECT
    id,
    channel_slug,
    published_at,
    created_at,
    btrim(
      regexp_replace(
        lower(
          translate(
            title,
            'áàâãäéèêëíìîïóòôõöúùûüçñ',
            'aaaaaeeeeiiiiooooouuuucn'
          )
        ),
        '[^a-z0-9]+',
        ' ',
        'g'
      )
    ) AS title_norm
  FROM videos
)
DELETE FROM videos v
USING normed n1, normed n2
WHERE v.id = n1.id
  AND n1.channel_slug = n2.channel_slug
  AND n1.id <> n2.id
  AND n1.title_norm = n2.title_norm
  AND n1.title_norm <> ''
  AND (
    (
      n1.published_at IS NOT NULL
      AND n2.published_at IS NOT NULL
      AND n1.published_at > n2.published_at
      AND n1.published_at - n2.published_at <= interval '72 hours'
    )
    OR (
      n1.published_at IS NULL
      AND n2.published_at IS NULL
      AND n1.created_at > n2.created_at
    )
  );
