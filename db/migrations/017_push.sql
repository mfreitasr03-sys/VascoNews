-- Vasco News — notificações Web Push (autorização de Marlon,
-- 2026-12-11; prioridade: mercado da bola, depois pré-jogo).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- Três tabelas:
-- - push_subscriptions: assinatura anônima por aparelho (endpoint +
--   chaves p256dh/auth do PushSubscription do navegador). Sem
--   cadastro de usuário — é assim que o Web Push funciona. Assinatura
--   morta (push service responde 404/410) é removida no disparo.
-- - push_notifications: um registro por CLUSTER já notificado — é o
--   dedup que impede a mesma notícia, vinda de fontes diferentes,
--   de virar dois avisos. Sem FK de propósito: a retenção apaga
--   artigos/clusters órfãos depois de 30 dias e o registro de
--   "já avisei" não pode sumir junto (senão um fato antigo
--   reingerido avisaria de novo).
-- - push_deliveries: entrega por aparelho — alimenta o teto de
--   frequência por aparelho (máx. por hora, ver src/push.ts) e
--   impede o mesmo cluster de ir duas vezes para o mesmo aparelho.
--   FK para a assinatura com CASCADE (aparelho que cancelou não
--   deixa histórico); cluster_id sem FK pelo mesmo motivo acima.

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_success_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  failure_count INT NOT NULL DEFAULT 0
);
COMMENT ON TABLE push_subscriptions IS 'Assinaturas Web Push anonimas por aparelho (endpoint + chaves p256dh/auth). Sem cadastro de usuario. Assinatura morta (404/410 do push service) e removida no disparo (src/push.ts).';

CREATE TABLE IF NOT EXISTS push_notifications (
  cluster_id UUID PRIMARY KEY,
  article_id UUID,
  category TEXT NOT NULL,
  notified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE push_notifications IS 'Dedup de notificacao push por cluster: um aviso por fato, mesmo que a mesma noticia chegue de fontes diferentes. Sem FK: a retencao apaga artigos/clusters antigos e o registro de ja-avisei precisa sobreviver.';

CREATE TABLE IF NOT EXISTS push_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id UUID NOT NULL REFERENCES push_subscriptions (id) ON DELETE CASCADE,
  cluster_id UUID NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, cluster_id)
);
COMMENT ON TABLE push_deliveries IS 'Entregas de push por aparelho: teto de frequencia por hora e nunca o mesmo cluster duas vezes para o mesmo aparelho.';

CREATE INDEX IF NOT EXISTS idx_push_deliveries_subscription_sent
  ON push_deliveries (subscription_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_notifications_notified_at
  ON push_notifications (notified_at DESC);
