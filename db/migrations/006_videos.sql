-- Vasco News — Etapa 3.7: aba de Vídeos.
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez.
--
-- videos: um vídeo por linha, coletado do RSS público do canal
-- (https://www.youtube.com/feeds/videos.xml?channel_id=<id>). Guarda
-- SOMENTE id do vídeo, canal, título, descrição curta (<=280 chars),
-- miniatura (só a URL, como texto) e link original. Nunca baixa, corta
-- nem hospeda vídeos; o player é sempre o oficial do YouTube.
-- duration_seconds / is_live / embed_allowed: SÓ via YouTube Data API
-- (videos.list); sem YOUTUBE_API_KEY ficam NULL — o RSS não os traz.
-- Dedupe por video_id (UNIQUE + ON CONFLICT DO NOTHING), como o
-- url_hash dos artigos. published_at NULL nunca é removido pela
-- retenção (mesma regra dos artigos).
--
-- video_scores: classificação do vídeo (relevância 0-100, categoria
-- principal + até 2 secundárias, resumo), espelhando article_scores
-- (mesmo formato, mesma invalidação por content_hash). Sem a flag
-- needs_review dos artigos: vídeos abaixo do corte (>= 50) ficam
-- ocultos no /videos, mas NÃO são apagados — decisão documentada em
-- docs/DECISOES.md (Etapa 3.7). O resumo é por regras, com título e
-- descrição (nunca o corpo do vídeo; não há transcrição).
--
-- youtube_api_quota: uso diário da YouTube Data API em unidades,
-- persistido (não só em memória) para sobreviver a restarts e deploys.
-- Uma linha por dia (usage_date). Alimenta o controle de cota
-- configurável (config/youtube.json, padrão 10.000 unidades/dia).

CREATE TABLE IF NOT EXISTS videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL,
  channel_slug TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT,
  duration_seconds INT,
  published_at TIMESTAMPTZ,
  is_live BOOLEAN,
  embed_allowed BOOLEAN,
  url TEXT NOT NULL UNIQUE,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE videos IS 'Videos dos canais do YouTube (Etapa 3.7): titulo + descricao curta + miniatura (só URL) + link original. Sem download nem hospedagem.';
COMMENT ON COLUMN videos.video_id IS 'ID do video no YouTube (11 caracteres); chave de dedup (UNIQUE).';
COMMENT ON COLUMN videos.thumbnail_url IS 'URL da miniatura (i*.ytimg.com), só como texto — nunca baixada, proxyada ou hospedada.';
COMMENT ON COLUMN videos.duration_seconds IS 'Duracao em segundos, SÓ via YouTube Data API (videos.list). NULL sem chave (o RSS nao traz duracao).';
COMMENT ON COLUMN videos.is_live IS 'TRUE quando liveBroadcastContent = live (Data API). NULL sem chave.';
COMMENT ON COLUMN videos.embed_allowed IS 'status.embeddable da Data API. NULL sem chave.';
COMMENT ON COLUMN videos.url IS 'Link original https://www.youtube.com/watch?v=<video_id> (links /shorts/ do RSS sao normalizados para watch).';

CREATE INDEX IF NOT EXISTS idx_videos_published_at ON videos (published_at DESC NULLS LAST, id DESC);
CREATE INDEX IF NOT EXISTS idx_videos_channel_published ON videos (channel_slug, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_channel_id ON videos (channel_id);

CREATE OR REPLACE FUNCTION videos_updated_at_trigger() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_videos_updated_at ON videos;
CREATE TRIGGER trg_videos_updated_at
  BEFORE UPDATE ON videos
  FOR EACH ROW EXECUTE FUNCTION videos_updated_at_trigger();

CREATE TABLE IF NOT EXISTS video_scores (
  video_id UUID PRIMARY KEY REFERENCES videos (id) ON DELETE CASCADE,
  relevance_score INT NOT NULL CHECK (relevance_score BETWEEN 0 AND 100),
  relevance_method TEXT NOT NULL CHECK (relevance_method IN ('rules', 'llm', 'llm_fallback', 'mock')),
  relevance_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  primary_category TEXT NOT NULL REFERENCES categories (slug),
  secondary_categories TEXT[] NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL DEFAULT '',
  content_hash CHAR(64) NOT NULL,
  classified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE video_scores IS 'Classificacao da Etapa 3.7 por video: relevancia 0-100, categorias, resumo. Uma linha por video; espelha article_scores.';
COMMENT ON COLUMN video_scores.relevance_method IS 'rules = só regras (o classificador de vídeos é só regras por desenho; ver docs/DECISOES.md). llm/llm_fallback/mock reservados para uso futuro.';
COMMENT ON COLUMN video_scores.content_hash IS 'sha256(titulo + "\n" + descricao): se mudar, o video e reclassificado';
COMMENT ON COLUMN video_scores.summary IS 'Resumo de ate 2 linhas, gerado SO com base no titulo e na descricao armazenados. Nunca inventa fatos.';

CREATE INDEX IF NOT EXISTS idx_video_scores_relevance ON video_scores (relevance_score DESC);
CREATE INDEX IF NOT EXISTS idx_video_scores_category ON video_scores (primary_category);
CREATE INDEX IF NOT EXISTS idx_video_scores_hash ON video_scores (content_hash);

DROP TRIGGER IF EXISTS trg_video_scores_updated_at ON video_scores;
CREATE TRIGGER trg_video_scores_updated_at
  BEFORE UPDATE ON video_scores
  FOR EACH ROW EXECUTE FUNCTION videos_updated_at_trigger();

CREATE TABLE IF NOT EXISTS youtube_api_quota (
  usage_date DATE PRIMARY KEY DEFAULT CURRENT_DATE,
  units_used INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE youtube_api_quota IS 'Uso diario da YouTube Data API em unidades (Etapa 3.7). Uma linha por dia; alimenta o teto configuravel de config/youtube.json.';
COMMENT ON COLUMN youtube_api_quota.units_used IS 'Unidades consumidas no dia (videos.list = 1 unidade por chamada, ate 50 videos).';

DROP TRIGGER IF EXISTS trg_youtube_api_quota_updated_at ON youtube_api_quota;
CREATE TRIGGER trg_youtube_api_quota_updated_at
  BEFORE UPDATE ON youtube_api_quota
  FOR EACH ROW EXECUTE FUNCTION videos_updated_at_trigger();
