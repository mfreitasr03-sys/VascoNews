-- Vasco365 — Radar do Mercado da Bola (autorização de Marlon,
-- 2026-12-11; curadoria MANUAL aprovada por ele — nada de extração
-- automática publicando status de negociação).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- Uma tabela: mercado_movimentacoes — cada linha é uma movimentação
-- acompanhada pelo Radar (jogador chegando ou saindo), criada e
-- editada só pela curadoria (endpoints /admin/mercado com o token
-- administrativo; ver src/mercado.ts e src/server.ts). A leitura
-- pública (GET /mercado) devolve só as ativas, agrupadas por direção.
--
-- Status por direção (validado no servidor E aqui, como defesa em
-- profundidade — status inválido não grava):
--   chegando: sondado | negociando | encaminhado | contratado
--   saindo:   sondado | negociando | encaminhado | vendido
--
-- Sem foto hospedada: photo_url, quando existir, é só URL externa
-- oficial (https) — nunca baixar/hospedar mídia de terceiros; o
-- front usa avatar de iniciais quando não há foto.
-- article_id referencia a matéria relacionada do portal; a retenção
-- apaga artigos antigos (30 dias), então ON DELETE SET NULL — a
-- movimentação sobrevive sem o link interno.
--
-- Seed inicial VAZIO de propósito: nenhum jogador inventado. A
-- primeira lista real entra pela curadoria, aprovada pelo Marlon.

CREATE TABLE IF NOT EXISTS mercado_movimentacoes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_name TEXT NOT NULL CHECK (length(btrim(player_name)) > 0),
  position TEXT,
  current_club TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('chegando', 'saindo')),
  status TEXT NOT NULL CHECK (
    status IN ('sondado', 'negociando', 'encaminhado', 'contratado', 'vendido')
  ),
  note TEXT,
  article_id UUID REFERENCES articles (id) ON DELETE SET NULL,
  article_url TEXT,
  photo_url TEXT,
  sort_order INT NOT NULL DEFAULT 0,
  featured BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT mercado_status_por_direcao CHECK (
    (direction = 'chegando' AND status IN ('sondado', 'negociando', 'encaminhado', 'contratado'))
    OR (direction = 'saindo' AND status IN ('sondado', 'negociando', 'encaminhado', 'vendido'))
  )
);
COMMENT ON TABLE mercado_movimentacoes IS 'Radar do Mercado da Bola: movimentacoes (chegando/saindo) com curadoria manual aprovada pelo Marlon. Leitura publica em GET /mercado (so ativas); escrita so via /admin/mercado com token administrativo. Seed vazio: nenhum jogador inventado.';

CREATE INDEX IF NOT EXISTS idx_mercado_movimentacoes_publico
  ON mercado_movimentacoes (active, direction, updated_at DESC);
