-- Vasco News — PR (A) Classificação e ingestão: flag de revisão.
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez.
--
-- article_scores.needs_review: artigo com relevância 30–49 fica marcado
-- para revisão humana. A banda 30–49 é a zona cinzenta entre o irrelevante
-- claro (< 30, ex.: matéria de outro time que só cita o Vasco de passagem)
-- e o corte do feed (>= 50): são os casos em que as regras não decidiram
-- com folga — tipicamente nome de jogador/alvo só no título ou menção ao
-- Vasco só no trecho — e um olhar humano (ou o LLM, quando houver chave)
-- pode corrigir o score. Exemplos reais do corpus local (2026-12-08):
-- "Breno Sales recebe nova proposta do Arsenal..." e "Vale a pena? Veja os
-- números de Kaio César pelo Corinthians", ambos com score 40.
--
-- A flag é mantida por TRIGGER (não pelo código da aplicação): qualquer
-- caminho que grave article_scores (regras, LLM, backfill, reclassificação)
-- marca/desmarca automaticamente, sem depender de cada escritor lembrar
-- de calcular. O UPDATE final preenche as linhas já existentes.
-- Exposição: GET /ingestion/status (contagem review.needs_review),
-- GET /feed e GET /clusters/:id (campo needs_review por artigo) e o log
-- de classificação (classify_done.needsReview).

ALTER TABLE article_scores
  ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_article_scores_needs_review
  ON article_scores (needs_review) WHERE needs_review;

CREATE OR REPLACE FUNCTION article_scores_needs_review_trigger() RETURNS trigger AS $$
BEGIN
  NEW.needs_review := (NEW.relevance_score BETWEEN 30 AND 49);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_article_scores_needs_review ON article_scores;
CREATE TRIGGER trg_article_scores_needs_review
  BEFORE INSERT OR UPDATE ON article_scores
  FOR EACH ROW EXECUTE FUNCTION article_scores_needs_review_trigger();

UPDATE article_scores
   SET needs_review = (relevance_score BETWEEN 30 AND 49)
 WHERE needs_review IS DISTINCT FROM (relevance_score BETWEEN 30 AND 49);

COMMENT ON COLUMN article_scores.needs_review IS 'Score 30-49: zona cinzenta entre irrelevante claro (<30) e corte do feed (>=50); marcado para revisao humana. Mantido por trigger.';
