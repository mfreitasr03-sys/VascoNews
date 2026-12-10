-- Vasco News — Bolão, etapa B2: jogos e resultados via API-Football
-- (migration 013). PostgreSQL 16/17. Migration idempotente: pode ser
-- rodada mais de uma vez.
--
-- Decisão D2 de Marlon (2026-12-09): fonte de resultados é a
-- API-Football, plano gratuito (100 requisições/dia, 10/min, sem
-- cartão; base https://v3.football.api-sports.io/, header
-- x-apisports-key). A chave vai SÓ por variável de ambiente
-- API_FOOTBALL_KEY no provedor de hospedagem — nunca no repo, no
-- chat, em logs ou na PR.
--
-- A B2 PREENCHE as tabelas da B0 (bolao_editions, bolao_matches,
-- bolao_match_players) e registra resultados — não cria tabela nova.
-- Esta migration só adiciona os campos que a sincronização precisa:
--
-- (a) bolao_editions.api_league_id / api_season: o mapeamento
--     edição ↔ liga da API-Football (ex.: Campeonato Carioca 2027
--     ↔ league id da API, season 2027). O id da liga é
--     configurável (env BOLAO_API_FOOTBALL_LEAGUE_ID, padrão 74) e
--     DEVE ser confirmado ao vivo antes da primeira sincronização
--     real: GET /leagues?search=Carioca&season=2027 com a chave —
--     ver src/bolao/check-coverage.ts e docs/DECISOES.md (B2).
--     A sincronização ainda verifica, a cada rodada, que o
--     league.name devolvido pela API contém "Carioca" e recusa
--     escrever se não contiver (defesa contra league id errado).
-- (b) bolao_matches.api_fixture_id: id do jogo na API-Football,
--     UNIQUE por (edition_id, api_fixture_id) — é a chave de
--     idempotência da sincronização dentro da edição (o mesmo jogo
--     nunca é inserido duas vezes na mesma edição). result_synced_at
--     marca quando o resultado oficial foi registrado (NULL = jogo sem
--     resultado sincronizado; a sincronização só re-aplica o resultado
--     dos jogos sem ele, salvo `force`).
--
-- Revisão (decisão de Marlon, 2026-12-09 ~21:41 -03 — retirada do
-- autor do gol): a alínea (c) original desta migration, que adicionava
-- bolao_match_players.goals_scored a partir dos eventos Goal da API,
-- foi REMOVIDA antes do merge. A B2 carrega jogos + resultado oficial
-- apenas; a tabela bolao_match_players (B0, já mergeada) fica sem uso
-- por enquanto (reservada) — ver docs/DECISOES.md (B2).
--
-- Orçamento de requisições (plano gratuito, 100/dia): a rodada
-- diária usa 1 requisição para a lista de jogos (fixtures?league&
-- season), que já traz o placar oficial dos encerrados — sem
-- requisição extra por jogo. Dia típico de rodada (6 jogos): 1
-- requisição. Dia sem jogos: 1. Sem polling, sem placar ao vivo — ver
-- src/bolao/sync.ts e docs/DECISOES.md (B2).

-- ---------------------------------------------------------------------------
-- (a) bolao_editions: mapeamento para a liga da API-Football
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_editions ADD COLUMN IF NOT EXISTS api_league_id INT;
ALTER TABLE bolao_editions ADD COLUMN IF NOT EXISTS api_season INT;

COMMENT ON COLUMN bolao_editions.api_league_id IS 'Bolao B2: id da liga na API-Football (ex.: Campeonato Carioca). Confirmado ao vivo antes da 1a sincronizacao (ver check-coverage).';
COMMENT ON COLUMN bolao_editions.api_season IS 'Bolao B2: temporada na API-Football (ex.: 2027).';

-- ---------------------------------------------------------------------------
-- (b) bolao_matches: id do jogo na API + marca de sincronização
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_matches ADD COLUMN IF NOT EXISTS api_fixture_id INT;
ALTER TABLE bolao_matches ADD COLUMN IF NOT EXISTS result_synced_at TIMESTAMPTZ;

-- UNIQUE por (edition_id, api_fixture_id): o mesmo id de jogo da
-- API nunca se duplica DENTRO de uma edição, e a sincronização de
-- uma edição nunca toca nos jogos de outra (o upsert usa
-- ON CONFLICT (edition_id, api_fixture_id)). Permite vários NULLs
-- em api_fixture_id: jogos inseridos à mão (testes, B0/B1) sem
-- api_fixture_id continuam válidos.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bolao_matches_edition_api_fixture
  ON bolao_matches (edition_id, api_fixture_id);

-- Índice antigo (versão prévia desta migration, nunca mergeada):
-- a unicidade agora é por (edition_id, api_fixture_id).
DROP INDEX IF EXISTS idx_bolao_matches_api_fixture_id;

COMMENT ON COLUMN bolao_matches.api_fixture_id IS 'Bolao B2: id do jogo (fixture) na API-Football. UNIQUE por (edition_id, api_fixture_id): chave de idempotencia da sincronizacao dentro da edicao.';
COMMENT ON COLUMN bolao_matches.result_synced_at IS 'Bolao B2: quando o resultado oficial foi registrado a partir da API-Football (NULL = sem resultado sincronizado).';
