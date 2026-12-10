-- Vasco News — Bolão, follow-up da B4: lançamentos de ajuste em
-- bolao_points_history (decisão de Marlon, 2026-12-10; achado nº 1
-- da revisão de terceira via (blindspot) da PR #36).
--
-- Problema: bolao_points_history tinha prediction_id UNIQUE (um
-- lançamento por palpite, criado na B1). Corrigir um resultado é
-- ação ROTINEIRA de operador — o sync com --force sobrescreve o
-- placar de um jogo finalizado —, mas a apuração não tinha como
-- corrigir os pontos sem reescrever o histórico, o que a regra
-- append-only proíbe. Por isso a unicidade passa a ser
-- (prediction_id, adjustment_seq): o lançamento original tem
-- adjustment_seq = 0; cada correção soma um lançamento NOVO com
-- seq crescente e os pontos NOVOS (totais, nunca negativos — os
-- CHECKs de pontos continuam valendo). O lançamento original
-- nunca é reescrito. O lançamento mais recente por palpite é o
-- vigente; o ranking lê bolao_scoring (uma linha por palpite,
-- atualizada na correção), então não há dupla contagem.
--
-- Nenhum dado existente muda: os lançamentos atuais ganham
-- adjustment_seq = 0. Migration idempotente: pode ser rodada mais
-- de uma vez.

ALTER TABLE bolao_points_history
  ADD COLUMN IF NOT EXISTS adjustment_seq INT NOT NULL DEFAULT 0;

-- Remove a UNIQUE antiga de prediction_id (nome padrão do
-- Postgres para o UNIQUE inline da B1) e cria a UNIQUE composta.
-- O DO $$ com IF EXISTS torna a remoção idempotente; o CREATE
-- UNIQUE INDEX ... IF NOT EXISTS torna a criação idempotente.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bolao_points_history_prediction_id_key'
      AND conrelid = 'bolao_points_history'::regclass
  ) THEN
    ALTER TABLE bolao_points_history
      DROP CONSTRAINT bolao_points_history_prediction_id_key;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bolao_points_history_prediction_seq
  ON bolao_points_history (prediction_id, adjustment_seq);

COMMENT ON COLUMN bolao_points_history.prediction_id IS 'Palpite apurado. Um lancamento original por palpite (adjustment_seq = 0); correcoes de resultado somam lancamentos de ajuste (adjustment_seq crescente).';
COMMENT ON COLUMN bolao_points_history.adjustment_seq IS 'Bolao B4 follow-up: sequencia de lancamentos por palpite. 0 = lancamento original da apuracao; 1, 2, ... = ajustes de correcao de resultado (--force). O lancamento mais recente por palpite e o vigente.';
COMMENT ON TABLE bolao_points_history IS 'Bolao B1: historico de pontos por palpite apurado (append-only). B4 follow-up: correcao de resultado registra um novo lancamento (adjustment_seq crescente) com os pontos novos; o original nunca e reescrito.';
