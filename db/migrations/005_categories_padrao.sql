-- Vasco News — PR categorias-e-imagens: padronização das categorias.
--
-- 1. A categoria `geral` deixa de existir. Os vínculos de article_categories
--    que hoje apontam para ela são REATRIBUÍDOS para `outros` — nada é
--    apagado: o artigo continua existindo e continua classificado (a
--    classificação da Etapa 2 nunca emitiu `geral`; era só a categoria
--    default da fonte na ingestão e o seed da Etapa 1).
-- 2. O nome exibido de `mercado-da-bola` passa de "Mercado da Bola" para
--    "Mercado". O SLUG NÃO MUDA (o app usa o slug como identificador).
-- 3. `outros` é garantido aqui porque a 001 não o semeava (só o seed o
--    criava) e o migrate roda antes do seed no deploy.
--
-- Idempotente: rodar duas vezes é no-op (ON CONFLICT DO NOTHING; os
-- DELETEs/UPDATEs não acham mais nada na 2ª vez).

-- Garante `outros` (alvo da reatribuição) antes de mover os vínculos.
INSERT INTO categories (slug, name) VALUES ('outros', 'Outros')
ON CONFLICT (slug) DO NOTHING;

-- Reatribui os vínculos de `geral` para `outros`. O ON CONFLICT DO NOTHING
-- protege a PK (article_id, category_id) caso o artigo já tenha `outros`.
INSERT INTO article_categories (article_id, category_id)
SELECT ac.article_id, (SELECT id FROM categories WHERE slug = 'outros')
  FROM article_categories ac
  JOIN categories c ON c.id = ac.category_id AND c.slug = 'geral'
ON CONFLICT DO NOTHING;

-- Remove os vínculos restantes de `geral` e a linha `geral`.
DELETE FROM article_categories
 WHERE category_id IN (SELECT id FROM categories WHERE slug = 'geral');
DELETE FROM categories WHERE slug = 'geral';

-- Nome exibido padronizado (slug mantido).
UPDATE categories SET name = 'Mercado' WHERE slug = 'mercado-da-bola';
