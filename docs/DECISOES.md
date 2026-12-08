# Decisões — Etapa 1 (Fundação)

## Stack

- **Backend: Node 20 + Fastify + TypeScript (ESM).** Fastify pelo baixo
  overhead e tipagem; nada além dele como framework — rotas, validação
  mínima e cache manual. Alternativas consideradas: NestJS (pesado demais
  para o MVP) e Python/FastAPI (equipe optou por um único runtime JS/TS do
  back ao futuro PWA).
- **Banco: PostgreSQL 16.** Full-text nativo (`tsvector` + GIN, config
  `portuguese`) evita um serviço de busca separado nesta etapa.
- **Cache: Redis 7 opcional com fallback em memória.** `src/cache.ts`
  tenta o Redis e cai para `Map` com TTL se indisponível; o app funciona
  sem Redis. Em produção o Redis é recomendado (cache compartilhado entre
  réplicas da API).
- **Agendamento: `node-cron` dentro do worker.** Não depende de cron do SO
  nem de agendador externo; o intervalo vem de `INGEST_INTERVAL_MINUTES`.
- **Configuração: `config/sources.config.json` + env.** Nenhum valor fixo
  no código: fontes, intervalos, timeouts e limites vêm de config/env.

## Schema

Tabelas exatamente: `sources`, `articles`, `categories`,
`article_categories` (junção N-N obrigatória), `clusters`, `users`,
`favorites`, `preferences`. `article_clusters` existe como apoio ao
agrupamento (um artigo pertence a no máximo 1 cluster na Etapa 1).

- `articles.url_hash` (`sha256` da URL canônica) é a chave de dedup
  primária, com `UNIQUE` + `ON CONFLICT DO NOTHING`.
- `article_categories` em vez de `category_id` em `articles`: um artigo
  pode ganhar outras categorias na Etapa 2 (classificação por IA) sem
  migração.
- `search_vector` mantido por trigger (`title` peso A, `excerpt` peso B).
- `preferences.alerts` é `jsonb` (ex.: `{"jogo": true, ...}`) para os
  alertas por tema da Etapa 4 sem nova migração.

## Dedup

1. **URL**: canônica = remove `utm_*`, `fbclid`, `gclid` e fragmento;
   `url_hash = sha256(canônica)`. Colisão de URL = duplicata certa.
2. **Título**: normalização (lowercase, sem acento/pontuação, stopwords)
   + similaridade de Jaccard sobre tokens, **threshold 0,85**, janela de
   48h. Acima do threshold, o artigo novo entra no cluster do artigo
   existente (ou cria um cluster com o mais antigo como representante).
3. Limitação conhecida: Jaccard por token erra em títulos muito curtos ou
   com paráfrase pesada — o clustering semântico completo é da Etapa 2.

## Robots e termos de uso

- Antes de cada fetch, `robots.txt` do domínio é consultado (cache 24h em
  memória). Se proibir o caminho do feed, a fonte é pulada e
  `sources.last_error = 'robots_disallow'`.
- RSS/Atom existe para agregação, mas respeitamos `robots.txt` e os
  termos: exibimos só título, trecho curto (≤280 chars), miniatura e link
  original; o User-Agent se identifica como agregador não-oficial.
- **Sem scraping nesta etapa**: só RSS e APIs oficiais (YouTube Data API).

## Limites de conteúdo

- `excerpt` truncado em `MAX_EXCERPT_CHARS` (padrão 280), sem HTML.
- A API nunca expõe `articles.raw` nem corpo completo — só título, trecho,
  miniatura, fonte, data e link original.
- Todas as respostas carregam o header de disclaimer (projeto
  independente, sem vínculo oficial).

## Paginação e busca

- Cursor opaco `base64url(published_at|id)`, ordenação
  `published_at DESC, id DESC` (estável, sem `OFFSET`).
- Busca `q` usa `plainto_tsquery('portuguese', q)` sobre o `search_vector`.
- Filtros de data `from`/`to` (ISO) sobre `published_at`.

## O que fica para a Etapa 2

- Classificação de relevância para o Vasco e de categoria (hoje a
  categoria é só a default da fonte; feeds gerais trazem outros times).
- Clustering semântico completo + resumo de até 2 linhas por cluster.
- `clusters.summary` e `articles.relevance_score` passam a ser
  preenchidos (hoje ficam nulos/zero).
