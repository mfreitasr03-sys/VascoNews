-- Vasco News — Bolão, etapa B2.1: fonte FERJ (migration 014).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- Contexto (decisão de Marlon, 2026-12-09 ~23:22 -03): a D2 foi
-- SUPERADA. O plano gratuito da API-Football NÃO cobre a temporada
-- 2027 do Carioca — a 1ª rodada manual do workflow (run
-- https://github.com/mfreitasr03-sys/VascoNews/actions/runs/48452864857)
-- falhou com erro da API: "Free plans do not have access to this
-- season, try from 2022 to 2024" (0 jogos). A fonte do Carioca 2027
-- passa a ser a FERJ (Central de Jogos, https://www.fferj.com.br/
-- partidas): oficial, gratuita, sem login e sem chave — ver
-- docs/DECISOES.md (B2.1) e o relatório da investigação em
-- workspace/goals/vasco-news-independent-news-aggregator/hidden_files/
-- ferj-investigacao-2026-12-09.md.
--
-- Esta migration NÃO cria tabela nova e NÃO toca nas 011–013. Só
-- adapta bolao_matches ao que a FERJ publica (e ao que ela ainda NÃO
-- publica):
--
-- (a) kickoff_at vira ANULÁVEL: a FERJ só divulga os horários exatos
--     na tabela detalhada ("desmembrada"), esperada para o início de
--     janeiro de 2027 (precedente de 2026). Até lá, os jogos entram
--     SEM hora — NUNCA se inventa horário. O travamento de palpites
--     no apito (B3) fica impreciso até a tabela detalhada preencher
--     os horários; ver docs/DECISOES.md (B2.1). Jogos vindos da
--     API-Football (B2) continuam com kickoff_at preenchido.
-- (b) kickoff_date DATE: a data do jogo quando a hora ainda é
--     desconhecida (ex.: os 6 jogos do Vasco sorteados em 27/11/2026
--     — datas das rodadas, sem hora). É a data que entra na chave
--     estável (c) e que a sincronização diária corrige quando a FERJ
--     publica a hora (o sync preenche kickoff_at e mantém a data).
-- (c) ferj_key TEXT + UNIQUE por (edition_id, ferj_key): a FERJ não
--     expõe id público de partida, então a chave estável da
--     sincronização é `AAAA-MM-DD|mandante-canonico|visitante-canonico`
--     (nomes normalizados sem acento/pontuação e sem sufixos como
--     "S.A.F", "F.C", "C.R" — ver normalizeTeamName/canonicalTeamKey
--     em src/bolao/ferj.ts). É a chave de idempotência da sincronização
--     FERJ dentro da edição (o mesmo jogo nunca é inserido duas vezes
--     na mesma edição). Permite vários NULLs em ferj_key: jogos da
--     B2 (API-Football, com api_fixture_id) continuam válidos sem ela.
-- (d) venue TEXT: estádio publicado pela FERJ (ex.: São Januário,
--     Maracanã) — informação de contexto para o bolão (B3), sem
--     regra associada.
--
-- O sync FERJ (src/bolao/sync-ferj.ts) ainda faz uma reconciliação
-- de data: se a FERJ publicar o jogo numa data até 2 dias diferente
-- da cadastrada (a data da rodada pode andar 1 dia na tabela
-- detalhada), a linha existente é corrigida (data/hora/chave) em vez
-- de duplicada — ver docs/DECISOES.md (B2.1).

-- ---------------------------------------------------------------------------
-- (a) kickoff_at anulável (sem hora inventada até a tabela detalhada)
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_matches ALTER COLUMN kickoff_at DROP NOT NULL;

-- ---------------------------------------------------------------------------
-- (b) data do jogo (quando a hora ainda é desconhecida)
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_matches ADD COLUMN IF NOT EXISTS kickoff_date DATE;

-- ---------------------------------------------------------------------------
-- (c) chave estável da FERJ + unicidade por edição
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_matches ADD COLUMN IF NOT EXISTS ferj_key TEXT;

-- UNIQUE por (edition_id, ferj_key): o mesmo jogo da FERJ nunca se
-- duplica DENTRO de uma edição, e a sincronização de uma edição nunca
-- toca nos jogos de outra (o upsert usa ON CONFLICT
-- (edition_id, ferj_key)). Permite vários NULLs em ferj_key: jogos
-- da B2 (api_fixture_id) continuam válidos sem ela.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bolao_matches_edition_ferj_key
  ON bolao_matches (edition_id, ferj_key);

-- ---------------------------------------------------------------------------
-- (d) estádio publicado pela FERJ
-- ---------------------------------------------------------------------------
ALTER TABLE bolao_matches ADD COLUMN IF NOT EXISTS venue TEXT;

COMMENT ON COLUMN bolao_matches.kickoff_at IS 'Bolao B2.1: apito (com hora). ANULAVEL desde a 014: a FERJ so divulga os horarios na tabela detalhada de janeiro/2027; ate la o jogo entra sem hora (nunca se inventa horario) e o travamento de palpites no apito fica impreciso — ver docs/DECISOES.md (B2.1).';
COMMENT ON COLUMN bolao_matches.kickoff_date IS 'Bolao B2.1: data do jogo quando a hora ainda e desconhecida (tabela sorteada da FERJ, sem horarios). Entra na ferj_key; o sync corrige data/hora quando a FERJ publica a tabela detalhada.';
COMMENT ON COLUMN bolao_matches.ferj_key IS 'Bolao B2.1: chave estavel da FERJ — AAAA-MM-DD|mandante-canonico|visitante-canonico (nomes normalizados, sem sufixos como S.A.F/F.C/C.R). UNIQUE por (edition_id, ferj_key): chave de idempotencia da sincronizacao FERJ dentro da edicao. NULL nos jogos da B2 (api_fixture_id).';
COMMENT ON COLUMN bolao_matches.venue IS 'Bolao B2.1: estadio publicado pela FERJ (ex.: Sao Januario, Maracana). Informacao de contexto, sem regra associada.';
