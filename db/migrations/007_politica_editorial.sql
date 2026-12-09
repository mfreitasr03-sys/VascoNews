-- Vasco News — Política Editorial / Republicação / FAQ.
-- PostgreSQL 16. Migration idempotente: pode ser rodada mais de uma vez.
--
-- content_takedowns: registro de pedidos de retirada de conteúdo
-- (artigos e vídeos) e da providência adotada — a AUDITORIA da política
-- de retirada (docs/POLITICA-EDITORIAL.md). Uma linha por pedido;
-- NUNCA é apagada (nem pela retenção, que só toca em articles/videos
-- e seus dependentes — ver src/ingest/retention.ts). O status 'active'
-- esconde o conteúdo de TODAS as áreas públicas (feed, clusters,
-- busca, detalhe, vídeos); 'revoked' é a volta com nova autorização
-- ou fundamento adequado — o registro continua existindo, com
-- resolved_at preenchido, para documentar a ocorrência.
--
-- content_ref: para artigos, o url_hash (sha256 da URL canônica —
-- src/ingest/dedup.ts); para vídeos, o video_id do YouTube (11
-- caracteres). É o que as consultas públicas usam no NOT EXISTS e o
-- que a ingestão consulta antes de (re)inserir: URL/video_id com
-- retirada ativa NÃO é reimportado (a trava contra republicação
-- automática do conteúdo retirado).
--
-- articles: suporte à republicação integral (docs/POLITICA-EDITORIAL.md).
-- full_text / original_author / republication_basis /
-- republicado_integral. O texto completo SÓ é servido pela API quando
-- republicado_integral = true — e o CHECK exige base registrada
-- nesse caso. Não há busca automática de texto completo: o campo é
-- preenchido por entrada explícita/manual futura; sem conteúdo real
-- hoje, nada é exibido. A coleta continua sendo RSS/API (trecho curto
-- de até 280 caracteres); a fundação "nunca exibir texto completo"
-- foi estreitada APENAS para o caso republicado com base registrada,
-- por decisão expressa de Marlon (2026-12-09), com o alerta legal
-- registrado em docs/DECISOES.md.
--
-- republication_basis: a base alegada para a republicação integral,
-- registrada honestamente por artigo — 'autorizacao_documentada'
-- (autorização do titular), 'licenca' (licença) ou
-- 'sem_autorizacao_presuncao_publica' (a presunção da política
-- aprovada: matéria pública na internet). O valor fica visível no
-- registro interno e na resposta pública do artigo republicado, para
-- que a base de cada republicação seja auditável.

CREATE TABLE IF NOT EXISTS content_takedowns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_kind TEXT NOT NULL CHECK (content_kind IN ('article', 'video')),
  content_ref TEXT NOT NULL,
  source_slug TEXT,
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  resolved_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE content_takedowns IS 'Pedidos de retirada de conteudo (politica editorial): auditoria permanente; nunca apagada. status active esconde o conteudo de todas as areas publicas.';
COMMENT ON COLUMN content_takedowns.content_kind IS 'article = artigo (content_ref = url_hash) | video = video do YouTube (content_ref = video_id).';
COMMENT ON COLUMN content_takedowns.content_ref IS 'Referencia do conteudo retirado: url_hash do artigo ou video_id do video.';
COMMENT ON COLUMN content_takedowns.requested_by IS 'Quem pediu a retirada (veiculo, autor ou representante legitimo) — identificacao da solicitacao.';
COMMENT ON COLUMN content_takedowns.status IS 'active = retirada vigente (conteudo oculto + trava de reimportacao) | revoked = revogada com nova autorizacao/fundamento (registro preservado).';

-- Uma só retirada ativa por conteúdo: o segundo pedido do mesmo
-- conteúdo vira no-op (ON CONFLICT DO NOTHING) em vez de duplicar.
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_takedowns_active_unique
  ON content_takedowns (content_kind, content_ref) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_content_takedowns_ref
  ON content_takedowns (content_kind, content_ref);
CREATE INDEX IF NOT EXISTS idx_content_takedowns_status
  ON content_takedowns (status, requested_at DESC);

CREATE OR REPLACE FUNCTION content_takedowns_updated_at_trigger() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_content_takedowns_updated_at ON content_takedowns;
CREATE TRIGGER trg_content_takedowns_updated_at
  BEFORE UPDATE ON content_takedowns
  FOR EACH ROW EXECUTE FUNCTION content_takedowns_updated_at_trigger();

-- Suporte à republicação integral na tabela de artigos (ver cabeçalho).
ALTER TABLE articles ADD COLUMN IF NOT EXISTS full_text TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS original_author TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS republication_basis TEXT
  CHECK (republication_basis IS NULL OR republication_basis IN (
    'autorizacao_documentada', 'licenca', 'sem_autorizacao_presuncao_publica'
  ));
ALTER TABLE articles ADD COLUMN IF NOT EXISTS republicado_integral BOOLEAN NOT NULL DEFAULT FALSE;

-- Artigo marcado como republicado integralmente TEM que ter a base
-- registrada — sem base, a marcação é rejeitada no banco.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'articles_republicado_basis_chk'
  ) THEN
    ALTER TABLE articles ADD CONSTRAINT articles_republicado_basis_chk
      CHECK (NOT republicado_integral OR republication_basis IS NOT NULL);
  END IF;
END $$;

COMMENT ON COLUMN articles.full_text IS 'Texto completo republicado (politica editorial). Servido pela API SOMENTE quando republicado_integral = true; NULL nos demais. Sem busca automatica: preenchimento manual/explicito futuro.';
COMMENT ON COLUMN articles.original_author IS 'Autor original da materia republicada, quando disponivel (regra 1 da republicacao integral).';
COMMENT ON COLUMN articles.republication_basis IS 'Base alegada da republicacao integral: autorizacao_documentada | licenca | sem_autorizacao_presuncao_publica. Obrigatoria quando republicado_integral = true.';
COMMENT ON COLUMN articles.republicado_integral IS 'TRUE = artigo republicado na integra (texto completo servido pela API). FALSE (padrao) = so titulo + trecho curto + link, como sempre.';
