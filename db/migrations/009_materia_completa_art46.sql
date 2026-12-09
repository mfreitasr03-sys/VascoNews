-- Vasco News — Matéria completa (art. 46, I, a): migration 009.
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- DECISÃO de Marlon (2026-12-09): publicar a matéria completa, tal
-- qual o Netvasco faz, sob a base legal do art. 46, I, a da Lei
-- 9.610/98 (reprodução, na imprensa diária ou periódica, de notícia
-- ou de artigo informativo publicado em diários ou periódicos, com a
-- menção do nome do autor, se assinado, e da publicação de onde foi
-- transcrito), assumindo os riscos — ver docs/DECISOES.md. A correção
-- aqui é dupla:
--
-- 1. O valor 'sem_autorizacao_presuncao_publica' (migration 007) está
--    ERRADO como base: disponibilidade pública na internet NÃO presume
--    autorização. Ele é substituído por 'excecao_art46' — a exceção
--    legal do art. 46, I, a. Linhas existentes com o valor antigo são
--    migradas para o novo (em produção não deve haver nenhuma: nada
--    foi republicado até aqui).
-- 2. A coleta do texto completo passa a ser AUTOMÁTICA, na ingestão
--    (src/ingest/fulltext.ts): para artigos recém-inseridos com score
--    >= corte do feed, busca a página da matéria, aplica o check de
--    robots.txt e extrai o corpo principal. Falha graciosa: sem texto
--    completo, a matéria continua como trecho curto + link.
--
-- O CHECK de republication_basis da 007 é INLINE na coluna, sem nome
-- próprio (o Postgres gera um nome). Por isso a troca é feita em DO
-- block: derruba todo CHECK da coluna cuja definição ainda menciona o
-- valor antigo e recria com NOME explícito
-- (articles_republication_basis_chk). Na 2ª aplicação não há CHECK
-- com o valor antigo nem constraint com o nome novo — nada a fazer.

-- 1. Linhas com o valor antigo (não deve haver nenhuma) migram para
--    a base correta, antes da troca do CHECK (senão o novo CHECK as
--    rejeitaria).
UPDATE articles SET republication_basis = 'excecao_art46'
 WHERE republication_basis = 'sem_autorizacao_presuncao_publica';

-- 2. Troca do CHECK de valores da base.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'articles'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%sem_autorizacao_presuncao_publica%'
  LOOP
    EXECUTE format('ALTER TABLE articles DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'articles_republication_basis_chk'
  ) THEN
    ALTER TABLE articles ADD CONSTRAINT articles_republication_basis_chk
      CHECK (republication_basis IS NULL OR republication_basis IN (
        'autorizacao_documentada', 'licenca', 'excecao_art46'
      ));
  END IF;
END $$;

-- 3. Estado da coleta automática do texto completo: sem estas colunas
--    a ingestão tentaria buscar o mesmo artigo bloqueado a cada rodada
--    (10 min). 'failed' só é tentado de novo 24h depois e só se a
--    matéria tem menos de 72h; 'skipped_robots'/'skipped_takedown' são
--    tentados de novo no mesmo ritmo (a retirada pode ser revogada, o
--    robots pode mudar). NULL = nunca tentado.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS fulltext_status TEXT
  CHECK (fulltext_status IS NULL OR fulltext_status IN (
    'ok', 'failed', 'skipped_robots', 'skipped_takedown'
  ));
ALTER TABLE articles ADD COLUMN IF NOT EXISTS fulltext_attempted_at TIMESTAMPTZ;

COMMENT ON COLUMN articles.republication_basis IS 'Base alegada da republicacao integral: autorizacao_documentada | licenca | excecao_art46 (excecao legal do art. 46, I, a, Lei 9.610/98 — reproducao na imprensa de noticia/artigo informativo, com atribuicao de autor e publicacao). Obrigatoria quando republicado_integral = true.';
COMMENT ON COLUMN articles.full_text IS 'Texto completo republicado (politica editorial, art. 46, I, a). Coletado automaticamente na ingestao (migration 009) a partir da pagina da materia, com check de robots.txt; servido pela API SOMENTE quando republicado_integral = true; NULL nos demais.';
COMMENT ON COLUMN articles.fulltext_status IS 'Estado da coleta automatica do texto completo: ok | failed | skipped_robots | skipped_takedown. NULL = nunca tentado.';
COMMENT ON COLUMN articles.fulltext_attempted_at IS 'Quando a coleta automatica do texto completo foi tentada pela ultima vez (para o ritmo de retentativa de failed).';
