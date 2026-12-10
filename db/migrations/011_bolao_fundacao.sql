-- Vasco News — Bolão, etapa B0: fundação de dados (decisões D1–D6 de
-- Marlon, 2026-12-09; plano em docs, "Plano do Bolão — Vasco News").
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- A B0 SÓ cria as tabelas. Nada de lógica aqui: cadastro/login é B1,
-- carga de jogos/resultados via API-Football é B2, telas são B3 e a
-- apuração (cálculo dos pontos) é B4. A pontuação aprovada (D3) é
-- placar exato 10, vencedor certo + placar errado 3 (máx. 10 por
-- jogo); sem artilheiro — o goleador foi retirado por decisão de
-- Marlon (2026-12-09 ~21:41 -03); o desempate é exatos →
-- vencedores → sorteio público. Nenhum desses números é calculado
-- nesta etapa.
--
-- Tabelas:
--
-- - bolao_editions: uma edição por campeonato por temporada
--   (ex.: 'Campeonato Carioca', '2027'). status: 'draft' (em
--   preparação), 'open' (rodada aberta para palpites) ou 'closed'
--   (campeonato encerrado, pódio definido).
-- - bolao_matches: jogos da edição. status 'scheduled' (sem placar),
--   'finished' (placar + fonte do resultado registrados) ou
--   'cancelled'. O placar é sempre os dois times juntos (nunca só um
--   lado) ou NULL nos dois.
-- - bolao_match_players: jogadores escaláveis para o palpite de
--   artilheiro de cada jogo, dos dois times (team 'home'/'away').
--   Um jogador por linha; o palpite escolhe no máximo um deles.
-- - bolao_predictions: palpite de um usuário num jogo: placar +
--   goleador opcional (scorer_player_id NULL = sem goleador).
--   unique(user_id, match_id): um palpite por usuário por jogo.
--   locked_at registra o travamento no apito (B3/B4 preenchem);
--   updated_at marca a última alteração antes do travamento.
-- - bolao_scoring: apuração de um palpite (uma linha por palpite):
--   pontos por componente e total, que é a soma dos três. A B4
--   preenche; a B0 só cria a tabela.
--
-- Invariantes que o schema NÃO consegue expressar e ficam para a
-- lógica (B3/B4): scorer_player_id deve ser um jogador do MESMO jogo
-- (o FK garante que o jogador existe, não que é do jogo certo);
-- palpite só pode ser criado/alterado antes do apito (locked_at);
-- idade mínima de 18 anos (D6) é verificada no cadastro (B1).

CREATE TABLE IF NOT EXISTS bolao_editions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  season TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (name, season)
);
COMMENT ON TABLE bolao_editions IS 'Bolao B0: edicoes do bolao, uma por campeonato por temporada (ex.: Campeonato Carioca 2027). status draft/open/closed.';
COMMENT ON COLUMN bolao_editions.status IS 'draft = em preparacao; open = rodada aberta para palpites; closed = campeonato encerrado, podio definido.';

CREATE TABLE IF NOT EXISTS bolao_matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_id UUID NOT NULL REFERENCES bolao_editions (id) ON DELETE CASCADE,
  round INT NOT NULL CHECK (round >= 1),
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  kickoff_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'finished', 'cancelled')),
  home_score INT CHECK (home_score IS NULL OR home_score >= 0),
  away_score INT CHECK (away_score IS NULL OR away_score >= 0),
  result_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (home_team <> away_team),
  CHECK ((home_score IS NULL AND away_score IS NULL) OR (home_score IS NOT NULL AND away_score IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_bolao_matches_edition ON bolao_matches (edition_id);
CREATE INDEX IF NOT EXISTS idx_bolao_matches_kickoff ON bolao_matches (kickoff_at);
COMMENT ON TABLE bolao_matches IS 'Bolao B0: jogos de uma edicao. Placar sempre os dois lados juntos ou NULL nos dois; result_source registra de onde veio o resultado oficial (B2: API-Football).';
COMMENT ON COLUMN bolao_matches.result_source IS 'Fonte do resultado oficial (ex.: api-football). Preenchida na B2 ao fechar o jogo.';

CREATE TABLE IF NOT EXISTS bolao_match_players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id UUID NOT NULL REFERENCES bolao_matches (id) ON DELETE CASCADE,
  player_name TEXT NOT NULL,
  team TEXT NOT NULL CHECK (team IN ('home', 'away')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, player_name)
);
CREATE INDEX IF NOT EXISTS idx_bolao_match_players_match ON bolao_match_players (match_id);
COMMENT ON TABLE bolao_match_players IS 'Bolao B0: jogadores escalaveis para o palpite de artilheiro de cada jogo, dos dois times. O palpite escolhe no maximo um (bolao_predictions.scorer_player_id).';

CREATE TABLE IF NOT EXISTS bolao_predictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  match_id UUID NOT NULL REFERENCES bolao_matches (id) ON DELETE CASCADE,
  home_score INT NOT NULL CHECK (home_score >= 0),
  away_score INT NOT NULL CHECK (away_score >= 0),
  scorer_player_id UUID REFERENCES bolao_match_players (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ,
  UNIQUE (user_id, match_id)
);
CREATE INDEX IF NOT EXISTS idx_bolao_predictions_match ON bolao_predictions (match_id);
CREATE INDEX IF NOT EXISTS idx_bolao_predictions_user ON bolao_predictions (user_id);
COMMENT ON TABLE bolao_predictions IS 'Bolao B0: palpites — um por usuario por jogo. scorer_player_id NULL = palpite sem goleador. locked_at = travamento no apito (B3/B4); updated_at = ultima alteracao antes do travamento.';
COMMENT ON COLUMN bolao_predictions.scorer_player_id IS 'Jogador escolhido para o bonus de artilheiro (no maximo um por jogo). O FK garante que o jogador existe; a pertenca ao MESMO jogo e verificada pela logica (B3/B4), nao pelo schema.';

CREATE TABLE IF NOT EXISTS bolao_scoring (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prediction_id UUID NOT NULL UNIQUE REFERENCES bolao_predictions (id) ON DELETE CASCADE,
  points_total INT NOT NULL DEFAULT 0 CHECK (points_total >= 0),
  points_score INT NOT NULL DEFAULT 0 CHECK (points_score >= 0),
  points_winner INT NOT NULL DEFAULT 0 CHECK (points_winner >= 0),
  points_scorer INT NOT NULL DEFAULT 0 CHECK (points_scorer >= 0),
  scored_at TIMESTAMPTZ,
  CHECK (points_total = points_score + points_winner + points_scorer)
);
COMMENT ON TABLE bolao_scoring IS 'Bolao B0: apuracao de um palpite (uma linha por palpite). points_score = placar exato (10), points_winner = vencedor certo (3), points_scorer = sempre 0 (sem artilheiro, retirado por decisao de Marlon); total e a soma. Preenchida pela B4.';
