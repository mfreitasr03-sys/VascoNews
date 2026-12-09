-- Vasco News — Netvasco com filtro de Fonte (decisão de Marlon, 2026-12-09).
-- PostgreSQL 16/17. Migration idempotente: pode ser rodada mais de
-- uma vez.
--
-- O Netvasco entra como 10ª fonte (config/sources.config.json), mas
-- SÓ com filtro de Fonte: cada item traz "Fonte: <nome>" no fim do
-- corpo, e só entram matérias cuja Fonte seja GE, X, Lance, UOL ou
-- Gazeta (allow-list em config, editável). Ver docs/DECISOES.md.
--
-- REGRA do Marlon: no Vasco News, essas matérias exibem APENAS a
-- fonte primária (o veículo original), NUNCA "Netvasco" — o Netvasco
-- é só o canal de coleta, invisível ao leitor. Por isso duas colunas:
--
-- - primary_source: chave do veículo primário normalizado
--   ('ge' | 'x' | 'lance' | 'uol' | 'gazeta'), o que a API expõe
--   como fonte exibida (nome: GE, X, Lance!, UOL, Gazeta Esportiva).
--   O source_id interno continua 'netvasco' (estatística de ingestão
--   por fonte não se mistura com a do veículo original).
-- - primary_source_raw: texto completo do marcador "Fonte:" como
--   veio ("X do jornalista Jorge Nicola/Canal do Nicola"), para
--   rastreabilidade e auditoria do crédito (art. 46, I, a).
--
-- Sem CHECK de valores: os valores vêm da allow-list em config, que
-- pode crescer sem migration. NULL nas duas = artigo de outra fonte
-- (ou anterior a esta migration).

ALTER TABLE articles ADD COLUMN IF NOT EXISTS primary_source TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS primary_source_raw TEXT;

COMMENT ON COLUMN articles.primary_source IS 'Veiculo primario da materia (fonte exibida): ge | x | lance | uol | gazeta. So preenchido para artigos vindos do Netvasco com filtro de Fonte (migration 010); o source_id interno continua netvasco. A API expoe o nome de exibicao (GE, X, Lance!, UOL, Gazeta Esportiva) no lugar de Netvasco.';
COMMENT ON COLUMN articles.primary_source_raw IS 'Texto completo do marcador "Fonte:" do Netvasco como veio (ex.: "X do jornalista Jorge Nicola/Canal do Nicola"), para rastreabilidade do credito (art. 46, I, a).';
