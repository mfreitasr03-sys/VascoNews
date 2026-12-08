-- Vasco News — Etapa 2: inteligência
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez.
--
-- Novas categorias da Etapa 2 (especificação): torcida, outros.
-- `geral` permanece no banco como legado da Etapa 1 (categoria default da
-- fonte na ingestão); a classificação da Etapa 2 usa só as 7 da especificação.
--
-- article_scores: classificação por artigo (relevância 0-100, categoria
-- principal + até 2 secundárias, resumo). Uma linha por artigo.
--
-- ai_cache: cache em Postgres de TODAS as respostas de IA, com chave por
-- hash do conteúdo (nunca só em memória). Um mesmo artigo nunca é
-- reprocessado enquanto o conteúdo não mudar. Guarda também tokens e custo
-- para o controle do limite diário.

INSERT INTO categories (slug, name) VALUES
  ('torcida', 'Torcida'),
  ('outros', 'Outros')
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS article_scores (
  article_id UUID PRIMARY KEY REFERENCES articles (id) ON DELETE CASCADE,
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
COMMENT ON TABLE article_scores IS 'Classificacao da Etapa 2 por artigo: relevancia 0-100, categorias, resumo. Uma linha por artigo.';
COMMENT ON COLUMN article_scores.relevance_method IS 'rules = so regras; llm = LLM real (Anthropic); llm_fallback = LLM chamado e falhou, valem as regras; mock = cliente simulado (testes/avaliacao)';
COMMENT ON COLUMN article_scores.content_hash IS 'sha256(titulo + "\n" + trecho): se mudar, o artigo e reclassificado';
COMMENT ON COLUMN article_scores.summary IS 'Resumo de ate 2 linhas, gerado SO com base no titulo e no trecho armazenados. Nunca inventa fatos.';

CREATE INDEX IF NOT EXISTS idx_article_scores_relevance ON article_scores (relevance_score DESC);
CREATE INDEX IF NOT EXISTS idx_article_scores_category ON article_scores (primary_category);
CREATE INDEX IF NOT EXISTS idx_article_scores_hash ON article_scores (content_hash);

CREATE OR REPLACE FUNCTION article_scores_updated_at_trigger() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_article_scores_updated_at ON article_scores;
CREATE TRIGGER trg_article_scores_updated_at
  BEFORE UPDATE ON article_scores
  FOR EACH ROW EXECUTE FUNCTION article_scores_updated_at_trigger();

CREATE TABLE IF NOT EXISTS ai_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('classify', 'summarize')),
  content_hash CHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  tokens_input INT NOT NULL DEFAULT 0,
  tokens_output INT NOT NULL DEFAULT 0,
  cost_usd NUMERIC(10, 6) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, content_hash)
);
COMMENT ON TABLE ai_cache IS 'Cache em Postgres das respostas de IA, chaveado por hash do conteudo. Nunca so em memoria; nunca reprocessa o mesmo conteudo.';
COMMENT ON COLUMN ai_cache.kind IS 'classify = relevancia+categorias de um artigo; summarize = resumo de um cluster';
COMMENT ON COLUMN ai_cache.cost_usd IS 'Custo real da chamada que gerou o payload (0 para regras/mock). Soma do dia alimenta o limite diario LLM_DAILY_COST_LIMIT_USD.';

CREATE INDEX IF NOT EXISTS idx_ai_cache_created_at ON ai_cache (created_at);
CREATE INDEX IF NOT EXISTS idx_ai_cache_model ON ai_cache (model);
