-- Vasco News — PR (A) ajuste da trava: LEASE na tabela ingest_lock.
-- PostgreSQL 16/17. Migration idempotente e SÓ aditiva: cria a tabela
-- ingest_lock (se não existir) e garante a única linha da trava
-- (id = 1); nada de DROP/ALTER em dados existentes.
--
-- POR QUE LEASE, E NÃO ADVISORY LOCK NEM TRANSAÇÃO ABERTA:
-- A trava anterior usava pg_try_advisory_lock(20261208) — session-level.
-- Produção usa Supabase com DATABASE_URL no Transaction pooler (host
-- aws-0-sa-east-1.pooler.supabase.com, porta 6543). Porta 6543 = modo
-- transação (Supavisor/PgBouncer transaction mode): a sessão do servidor
-- é devolvida ao pooler entre transações, e estado de sessão — como um
-- advisory lock — se perde silenciosamente quando o pooler reatribui a
-- sessão. PROVADO contra PgBouncer 1.24.1 local em modo transação: após
-- COMMIT + devolução da sessão, outra conexão pega o MESMO advisory
-- lock (ver ETAPA3-5-VERIFICACAO.md, ajuste da trava).
-- A alternativa (BEGIN + SELECT ... FOR UPDATE NOWAIT com a transação
-- aberta durante toda a rodada, ~2 min) foi descartada: uma transação
-- ociosa longa prende uma das poucas conexões do pooler, bloqueia
-- VACUUM, e se idle_in_transaction_session_timeout for definido a
-- transação é abortada no meio da rodada e o lock se perde
-- silenciosamente — o mesmo modo de falha, por outro timeout.
--
-- COMO FUNCIONA (src/server.ts):
--   Aquisição: UM UPDATE atômico —
--     UPDATE ingest_lock SET run_id, started_at = now(),
--       locked_until = now() + lease
--      WHERE id = 1 AND (locked_until IS NULL OR locked_until < now())
--     Sem transação aberta, sem conexão retida. O relógio é o do
--     Postgres nas duas pontas (aquisição e expiração): sem skew
--     relógio app/banco. Lease padrão 600s (env INGEST_LOCK_LEASE_SECONDS),
--     ~5x a rodada mais longa medida (~121s).
--   Liberação: UPDATE ... SET run_id/locked_until = NULL
--     WHERE id = 1 AND run_id = <meu> — só o dono solta o próprio lease.
--   Processo morto sem liberar: o lease expira sozinho (no máximo o
--     lease a partir do início da rodada) e a próxima rodada assume.
--   O 409 carrega o run_id do dono inclusive de outra instância, porque
--   o lease é dado confirmado — não estado de transação.

CREATE TABLE IF NOT EXISTS ingest_lock (
  id INTEGER PRIMARY KEY,
  run_id UUID,
  started_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO ingest_lock (id, run_id, started_at, locked_until)
VALUES (1, NULL, NULL, NULL)
ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE ingest_lock IS 'Trava da ingestao (POST /ingest): LEASE numa unica linha (id=1). Aquisicao atomica por UPDATE ... WHERE locked_until IS NULL OR locked_until < now(); validade em locked_until; liberacao explicita so pelo dono (WHERE run_id); expiracao automatica se o processo morrer. Sem estado de sessao: seguro no pooler Supabase em modo transacao (porta 6543), onde advisory lock de sessao se perde.';
COMMENT ON COLUMN ingest_lock.run_id IS 'run_id da rodada dona do lease (NULL quando livre). Dado confirmado: visivel a outras instancias, por isso o 409 carrega run_id mesmo entre instancias.';
COMMENT ON COLUMN ingest_lock.locked_until IS 'Validade do lease (now() do Postgres + INGEST_LOCK_LEASE_SECONDS, padrao 600s). Lease expirado pode ser assumido por outra rodada.';
