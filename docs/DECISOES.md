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

---

# Decisões — Etapa 2 (Inteligência)

## Relevância: regras primeiro, LLM só no ambíguo

- Pontuação 0–100 por regras baratas (`config/relevance.json`): `vasco` no
  título decide sozinho (+70); nome de elenco/comissão só no título é
  ambíguo (+45); `vasco` só no trecho é ambíguo (+25); nome só no trecho
  não decide (+20). Banda ambígua `[25, 70)` vai para o LLM; fora dela,
  valem as regras. No corpus de 319 artigos a banda ficou vazia (0
  ambíguos) — o caminho ambíguo existe para títulos só com nome de jogador
  ou menção ao Vasco só no trecho, que aparecem com mais fontes.
- Corte do feed `feed_cutoff = 50` (configurável). Abaixo do corte, o
  artigo some do `/feed` mas continua no banco e em `/articles`.
- Nomes de pessoas só entram na config depois de confirmados num artigo
  ingerido; nomes ambíguos entre clubes (`barboza`) ou com política
  (`jair`) ficam fora de propósito.
- O sufixo `"O post ... apareceu primeiro em ..."` dos feeds WordPress é
  removido antes de pontuar: ele repete o título no trecho e inflaria os
  sinais.

## Categorias: palavras-chave com consumo de expressões

- 7 categorias da especificação (`jogo`, `mercado-da-bola`, `base`, `saf`,
  `bastidores`, `torcida`, `outros`); principal + até 2 secundárias.
- Expressões multi-palavra casam antes e consomem as palavras: `"abre o
  jogo"` (idioma, bastidores) não conta `jogo`.
- Artigo irrelevante sempre cai em `outros`, mesmo com palavra de
  categoria. A classificação substitui a categoria default da fonte em
  `article_categories`.
- Limitação conhecida: sujeito vs ocasião — despedida de jogador contada
  como final de copa e patrocínio contado como semifinal. São os casos que
  o LLM deve arbitrar.

## Clusters: título + entidades + janela

- Jaccard do título `>= 0,5`, ou pessoa compartilhada + Jaccard `>= 0,25`,
  dentro de 72h. Representante = maior relevância (empate: mais antigo).
- O job reaproveita o id do cluster quando o conjunto de membros é
  idêntico e remove órfãos. Cluster de artigo irrelevante existe no banco,
  mas o `/feed` o esconde pelo corte de relevância.

## Resumo: extrativo, nunca inventado

- Trecho do representante (ou título, sem trecho), até 280 caracteres.
  O LLM, quando houver, resume o cluster a partir dos títulos/trechos
  armazenados — nunca inventa fatos, nomes, placares ou datas.

## Cache de IA em Postgres, nunca só em memória

- `ai_cache` (`kind`, `content_hash` únicos) guarda toda resposta de IA
  com modelo, tokens e custo; `article_scores` guarda a classificação por
  artigo com `content_hash` para invalidação. Sem a chave, o custo é zero
  e o método registrado é `rules`/`llm_fallback`/`mock` — nunca se finge
  que houve chamada real.

## LLM: interface substituível, Haiku 5.5, teto diário

- `LlmClient` + `AnthropicClient` (fetch direto, sem SDK) + `MockClient`
  (devolve as regras, custo zero). Lotes de até 10 artigos por chamada,
  JSON validado item a item; falha ou falta de chave = fallback para as
  regras, logado. Teto diário por env (`LLM_DAILY_COST_LIMIT_USD`, padrão
  US$ 1,00), medido pelo custo real em `ai_cache`.
- Preço verificado na doc oficial da Anthropic em 2026-12-08: Haiku 5.5 =
  US$ 0,10 / MTok entrada + US$ 0,50 / MTok saída (prompts ≤ 100k tokens).
  Estimativa: US$ 0,00–0,05 por 1.000 artigos (só ambíguos vão ao LLM).

## Feed por cluster

- `GET /feed` e `GET /clusters/:id` (+ aliases `/api/*`): um card por
  cluster, representante + demais fontes listadas, ordenado por data mais
  recente do cluster e relevância, filtro `?category=`. Cursor
  `base64url(latest|relevância|id)`.
- Armadilha registrada: não montar SELECT por concatenação depois de
  `ARTICLE_SELECT` (ele termina em `) c ON true`, cláusula FROM) — usar a
  constante própria `ARTICLE_SELECT_WITH_SCORE`.
