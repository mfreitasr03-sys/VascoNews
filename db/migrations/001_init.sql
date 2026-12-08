-- Vasco News — Etapa 1: fundação
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez.
-- Extensões: pgcrypto (gen_random_uuid) e unaccent (normalização de títulos).

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- ---------------------------------------------------------------------------
-- sources: origens de conteúdo (RSS ou YouTube). Configuradas em
-- config/sources.yaml; o seed sincroniza o YAML com esta tabela.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rss', 'youtube')),
  feed_url TEXT NOT NULL DEFAULT '',
  site_url TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  robots_respected BOOLEAN NOT NULL DEFAULT TRUE,
  fetch_interval_minutes INT NOT NULL DEFAULT 10,
  last_fetched_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE sources IS 'Fontes de ingestao (RSS/YouTube), configuradas via config/sources.yaml';
COMMENT ON COLUMN sources.robots_respected IS 'True quando o robots.txt do dominio permite o fetch do feed';

-- ---------------------------------------------------------------------------
-- categories: taxonomia fixa de temas do produto.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);
COMMENT ON TABLE categories IS 'Categorias de temas (alertas personalizados usam estes slugs)';

INSERT INTO categories (slug, name) VALUES
  ('jogo', 'Jogo'),
  ('mercado-da-bola', 'Mercado da Bola'),
  ('base', 'Base'),
  ('saf', 'SAF'),
  ('bastidores', 'Bastidores'),
  ('geral', 'Geral')
ON CONFLICT (slug) DO NOTHING;

-- ---------------------------------------------------------------------------
-- articles: item agregado. Guarda SOMENTE título, trecho curto (<=280 chars),
-- miniatura e link original. Nunca o corpo completo da matéria.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  external_id TEXT,
  url TEXT NOT NULL UNIQUE,
  url_hash CHAR(64) NOT NULL UNIQUE,
  title TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  published_at TIMESTAMPTZ,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lang TEXT NOT NULL DEFAULT 'pt-BR',
  relevance_score NUMERIC(5, 4) NOT NULL DEFAULT 0,
  title_norm TEXT NOT NULL DEFAULT '',
  search_vector TSVECTOR,
  raw JSONB NOT NULL DEFAULT '{}'::jsonb
);
COMMENT ON TABLE articles IS 'Artigos agregados: titulo + trecho curto + miniatura + link original. Sem corpo completo.';
COMMENT ON COLUMN articles.url_hash IS 'sha256 da URL canonica (sem utm_* e sem fragmento) — dedup primario';
COMMENT ON COLUMN articles.title_norm IS 'Titulo normalizado (lowercase, sem acento/pontuacao) — dedup por similaridade';
COMMENT ON COLUMN articles.raw IS 'Payload original do item (RSS/YouTube) para auditoria; nunca exposto na API';

CREATE INDEX IF NOT EXISTS idx_articles_url_hash ON articles (url_hash);
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles (published_at DESC NULLS LAST, id DESC);
CREATE INDEX IF NOT EXISTS idx_articles_source_published ON articles (source_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_search_vector ON articles USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_articles_title_norm ON articles (title_norm);

-- ---------------------------------------------------------------------------
-- article_categories: junção N-N artigo <-> categoria (obrigatória).
-- Um artigo pode ter várias categorias; a categoria default da fonte é
-- atribuída na ingestão e a classificação por IA (Etapa 2) pode adicionar
-- outras.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS article_categories (
  article_id UUID NOT NULL REFERENCES articles (id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES categories (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (article_id, category_id)
);
COMMENT ON TABLE article_categories IS 'Juncao N:N artigo <-> categoria';

CREATE INDEX IF NOT EXISTS idx_article_categories_category ON article_categories (category_id);

-- search_vector: título com peso A, trecho com peso B, config português.
CREATE OR REPLACE FUNCTION articles_search_vector_trigger() RETURNS trigger AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('portuguese', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('portuguese', coalesce(NEW.excerpt, '')), 'B');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_articles_search_vector ON articles;
CREATE TRIGGER trg_articles_search_vector
  BEFORE INSERT OR UPDATE OF title, excerpt ON articles
  FOR EACH ROW EXECUTE FUNCTION articles_search_vector_trigger();

-- ---------------------------------------------------------------------------
-- clusters: agrupamento de artigos sobre o mesmo fato. Na Etapa 1 o vínculo
-- é criado pelo dedup por similaridade de título; o clustering completo
-- (Etapa 2) reutiliza esta estrutura.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS clusters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  representative_article_id UUID REFERENCES articles (id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE clusters IS 'Agrupamento de artigos do mesmo fato; summary preenchido pela IA na Etapa 2';

CREATE OR REPLACE FUNCTION clusters_updated_at_trigger() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_clusters_updated_at ON clusters;
CREATE TRIGGER trg_clusters_updated_at
  BEFORE UPDATE ON clusters
  FOR EACH ROW EXECUTE FUNCTION clusters_updated_at_trigger();

CREATE TABLE IF NOT EXISTS article_clusters (
  article_id UUID NOT NULL REFERENCES articles (id) ON DELETE CASCADE,
  cluster_id UUID NOT NULL REFERENCES clusters (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (article_id, cluster_id)
);
COMMENT ON TABLE article_clusters IS 'Vinculo N:N artigo <-> cluster (um artigo pertence a no maximo 1 cluster na Etapa 1)';

CREATE INDEX IF NOT EXISTS idx_article_clusters_cluster ON article_clusters (cluster_id);

-- ---------------------------------------------------------------------------
-- users / favorites / preferences: identidade mínima (sem senha nesta etapa;
-- device_id para o PWA anônimo; email opcional). Auth completa fica para
-- etapas posteriores.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE,
  device_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE users IS 'Usuarios minimos: device_id (PWA anonimo) e/ou email opcional';

CREATE TABLE IF NOT EXISTS favorites (
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  article_id UUID NOT NULL REFERENCES articles (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, article_id)
);

CREATE TABLE IF NOT EXISTS preferences (
  user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  categories TEXT[] NOT NULL DEFAULT '{}',
  sources TEXT[] NOT NULL DEFAULT '{}',
  alerts JSONB NOT NULL DEFAULT '{}'::jsonb,
  daily_push_limit INT NOT NULL DEFAULT 3,
  dark_mode BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE preferences IS 'Preferencias por usuario: categorias/fontes seguidas, alertas por tema, limite diario de push';
COMMENT ON COLUMN preferences.alerts IS 'Ex.: {"jogo": true, "mercado-da-bola": true, "base": false, "saf": false, "bastidores": false}';

DROP TRIGGER IF EXISTS trg_preferences_updated_at ON preferences;
CREATE TRIGGER trg_preferences_updated_at
  BEFORE UPDATE ON preferences
  FOR EACH ROW EXECUTE FUNCTION clusters_updated_at_trigger();
