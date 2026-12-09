-- Vasco News — Bolão, etapa B1: cadastro (migration 012).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- Decisão de design (ver docs/DECISOES.md, seção B1): identidade via
-- Supabase Auth (GoTrue) — o backend NUNCA recebe nem armazena senha.
-- O front usa o Supabase Auth JS diretamente (signUp / signIn /
-- resetPasswordForEmail); o backend só verifica o token chamando
-- GET ${SUPABASE_URL}/auth/v1/user e usa o `sub` do JWT como id em
-- public.users. Por isso esta migration:
--
-- (a) estende public.users com nome, telefone e confirmação de 18+
--     (D6). O CHECK só exige nome + telefone quando age_confirmed é
--     true, então os testes da B0 (que inserem users só com e-mail)
--     continuam passando: age_confirmed nasce FALSE por padrão.
-- (b) cria bolao_points_history: append-only, um lançamento por
--     palpite apurado (prediction_id UNIQUE). A B4 escreverá
--     bolao_scoring + bolao_points_history na mesma transação.
-- (c) liga o RLS nas 7 tabelas do bolão + users, com policies para
--     os roles `authenticated` e `anon` usando auth.uid().
--
-- RLS — defesa em profundidade, NÃO o isolamento principal:
-- o pool do backend (src/server.ts) conecta como postgres, que
-- bypassa o RLS (superusuário/dono da tabela); o isolamento no
-- caminho Fastify é garantido pelo filtro user_id = sub em cada
-- query. O RLS protege o caminho PostgREST (o front NUNCA escreve
-- nessas tabelas direto; só o servidor escreve scoring/history).
-- Regras: `authenticated` lê/altera só a própria linha em users e
-- só os próprios palpites; scoring/history são SÓ leitura para o
-- dono (sem insert/update/delete); catálogo (editions/matches/
-- match_players) é leitura para authenticated e anon. `anon` NÃO
-- tem acesso a nenhuma tabela pessoal.
--
-- O banco local NÃO tem os roles `authenticated`/`anon` nem a função
-- auth.uid() do Supabase: a migration cria os roles se não
-- existirem, cria o shim auth.uid() (lendo request.jwt.claims → sub)
-- SOMENTE se a função ainda não existir (nunca sobrescreve a do
-- Supabase) e dá os GRANTs necessários aos dois roles.

-- ---------------------------------------------------------------------------
-- (a) users: nome, telefone, confirmação de 18+ (D6)
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS age_confirmed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS age_confirmed_at TIMESTAMPTZ;

-- Quem confirma 18+ tem que ter nome e telefone preenchidos. O CHECK
-- não barra name/phone com age_confirmed FALSE (perfil incompleto),
-- nem os users da B0 (só e-mail, age_confirmed FALSE por padrão).
-- A checagem de existência filtra pela TABELA certa (pg_constraint
-- + pg_class/conrelid): sem o join, um constraint de mesmo nome em
-- outra tabela faria a migration pular a criação nesta (correção da
-- auditoria da PR #29).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE c.conname = 'users_age_confirmed_chk' AND t.relname = 'users'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT users_age_confirmed_chk
      CHECK ((NOT age_confirmed) OR (name IS NOT NULL AND phone IS NOT NULL));
  END IF;
END $$;

-- Nome com no máximo 120 caracteres (correção da auditoria da
-- PR #29): o handler do POST /bolao/profile responde 400 acima
-- disso; o CHECK é defesa em profundidade para escrita direta.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE c.conname = 'users_name_length_chk' AND t.relname = 'users'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT users_name_length_chk
      CHECK (name IS NULL OR char_length(name) <= 120);
  END IF;
END $$;

COMMENT ON COLUMN users.name IS 'Bolao B1: nome de exibicao do cadastro (obrigatorio quando age_confirmed).';
COMMENT ON COLUMN users.phone IS 'Bolao B1: telefone (formato BR, obrigatorio quando age_confirmed).';
COMMENT ON COLUMN users.age_confirmed IS 'Bolao B1: confirmacao de maioridade (18+, D6). FALSE por padrao; sem ela o cadastro nao e valido.';
COMMENT ON COLUMN users.age_confirmed_at IS 'Bolao B1: quando a maioridade foi confirmada (preenchido pelo backend no POST /bolao/profile).';

-- ---------------------------------------------------------------------------
-- (b) bolao_points_history: um lançamento por palpite apurado
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bolao_points_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  edition_id UUID NOT NULL REFERENCES bolao_editions (id) ON DELETE CASCADE,
  match_id UUID NOT NULL REFERENCES bolao_matches (id) ON DELETE CASCADE,
  prediction_id UUID NOT NULL UNIQUE REFERENCES bolao_predictions (id) ON DELETE CASCADE,
  points_total INT NOT NULL DEFAULT 0 CHECK (points_total >= 0),
  points_score INT NOT NULL DEFAULT 0 CHECK (points_score >= 0),
  points_winner INT NOT NULL DEFAULT 0 CHECK (points_winner >= 0),
  points_scorer INT NOT NULL DEFAULT 0 CHECK (points_scorer >= 0),
  scored_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (points_total = points_score + points_winner + points_scorer)
);
CREATE INDEX IF NOT EXISTS idx_bolao_points_history_user ON bolao_points_history (user_id, scored_at DESC);
CREATE INDEX IF NOT EXISTS idx_bolao_points_history_edition ON bolao_points_history (edition_id);
COMMENT ON TABLE bolao_points_history IS 'Bolao B1: historico de pontos por palpite apurado (append-only; um lancamento por palpite). A B4 escreve scoring + history na mesma transacao.';
COMMENT ON COLUMN bolao_points_history.prediction_id IS 'Um lancamento por palpite (UNIQUE): a apuracao nao duplica pontos.';

-- ---------------------------------------------------------------------------
-- (c) RLS: roles, shim auth.uid(), policies e GRANTs
-- ---------------------------------------------------------------------------

-- Roles do Supabase Auth (já existem no projeto remoto; no banco
-- local são criados aqui para os testes de RLS).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon;
  END IF;
END $$;

-- Shim de auth.uid(): lê o sub do JWT que o PostgREST/Supabase
-- injeta em request.jwt.claims. Criado SOMENTE se a função ainda
-- não existir — no Supabase ela já existe e NUNCA é sobrescrita.
CREATE SCHEMA IF NOT EXISTS auth;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'auth' AND p.proname = 'uid' AND p.pronargs = 0
  ) THEN
    EXECUTE $fn$
      CREATE FUNCTION auth.uid() RETURNS uuid
      LANGUAGE sql STABLE AS $body$
        SELECT (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
      $body$
    $fn$;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon;

GRANT USAGE ON SCHEMA public TO authenticated, anon;

-- users: o dono lê e atualiza só a própria linha. Sem INSERT para
-- authenticated: o perfil é criado pelo backend (POST /bolao/profile).
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_select_own ON users;
CREATE POLICY users_select_own ON users
  FOR SELECT TO authenticated USING (id = auth.uid());
DROP POLICY IF EXISTS users_update_own ON users;
CREATE POLICY users_update_own ON users
  FOR UPDATE TO authenticated USING (id = auth.uid()) WITH CHECK (id = auth.uid());

-- bolao_editions / bolao_matches / bolao_match_players: catálogo
-- público — leitura para authenticated e anon, sem escrita.
ALTER TABLE bolao_editions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_editions_select ON bolao_editions;
CREATE POLICY bolao_editions_select ON bolao_editions
  FOR SELECT TO authenticated, anon USING (true);
ALTER TABLE bolao_matches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_matches_select ON bolao_matches;
CREATE POLICY bolao_matches_select ON bolao_matches
  FOR SELECT TO authenticated, anon USING (true);
ALTER TABLE bolao_match_players ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_match_players_select ON bolao_match_players;
CREATE POLICY bolao_match_players_select ON bolao_match_players
  FOR SELECT TO authenticated, anon USING (true);

-- bolao_predictions: o dono lê, insere e atualiza só os próprios
-- palpites (o travamento no apito é lógica da B3, não do RLS).
ALTER TABLE bolao_predictions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_predictions_select_own ON bolao_predictions;
CREATE POLICY bolao_predictions_select_own ON bolao_predictions
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS bolao_predictions_insert_own ON bolao_predictions;
CREATE POLICY bolao_predictions_insert_own ON bolao_predictions
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS bolao_predictions_update_own ON bolao_predictions;
CREATE POLICY bolao_predictions_update_own ON bolao_predictions
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- bolao_scoring / bolao_points_history: SÓ leitura para o dono
-- (via palpite / user_id). Sem INSERT/UPDATE/DELETE para
-- authenticated: só o servidor escreve (B4).
ALTER TABLE bolao_scoring ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_scoring_select_own ON bolao_scoring;
CREATE POLICY bolao_scoring_select_own ON bolao_scoring
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM bolao_predictions p
             WHERE p.id = bolao_scoring.prediction_id
               AND p.user_id = auth.uid())
  );
ALTER TABLE bolao_points_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS bolao_points_history_select_own ON bolao_points_history;
CREATE POLICY bolao_points_history_select_own ON bolao_points_history
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- GRANTs (o RLS só deixa passar quem tem GRANT + policy):
-- authenticated lê o catálogo e as tabelas pessoais (o filtro é a
-- policy); anon lê SÓ o catálogo. Sem GRANT de escrita para nenhum
-- dos dois roles nestas tabelas: a escrita é só via backend (role
-- postgres, que bypassa o RLS).
GRANT SELECT ON bolao_editions, bolao_matches, bolao_match_players TO authenticated, anon;
GRANT SELECT, UPDATE ON users TO authenticated;
GRANT SELECT, INSERT, UPDATE ON bolao_predictions TO authenticated;
GRANT SELECT ON bolao_scoring, bolao_points_history TO authenticated;
