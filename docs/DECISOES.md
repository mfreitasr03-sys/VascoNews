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

---

# Decisões — Etapa 3 (App PWA)

## Onde mora o app

- `app/` (não `frontend/`), React 19 + Vite 8 + TypeScript, sem framework
  pesado. O backend continua em `src/`; o app consome as APIs das Etapas
  1 e 2 e não as reimplementa. `app/` tem seu próprio `package.json` e
  vitest (jsdom); o vitest da raiz foi escopado a `test/` por
  `vitest.config.ts`, senão ele varreria `app/src/test` e falharia sem o
  ambiente jsdom.

## API por env, nunca fixa no código

- `VITE_API_URL`, default documentado `http://localhost:3000` (dev
  local). O Vite embute o valor no bundle no build — em produção, definir
  antes de `npm run build`.

## CORS no backend (correção encontrada pelo Lighthouse)

- A API é pública e só de leitura (GET): `Access-Control-Allow-Origin: *`
  + `GET, OPTIONS`, com preflight 204 (hook `onRequest` em
  `src/server.ts`). Sem isso o navegador bloqueia o fetch do PWA em
  outra origem. O `curl` não bloqueia CORS — o problema só apareceu com
  navegador de verdade. Não há auth nem escrita, então `*` é adequado;
  rever se um dia houver escrita/autenticação.

## Alias GET /categories (correção)

- Só existia `/api/categories`, embora o README documentasse
  `GET /categories` e as demais rotas tivessem os dois formatos. Alias
  adicionado (Etapa 3), com teste. O app usa `/categories` e tem fallback
  para a taxonomia fixa se a API falhar.

## "Em alta": ordenação no app, não no backend

- O `/feed` ordena por data; não há `?sort=relevance` na API da Etapa 2.
  A aba busca os clusters recentes (até 100, em 2 páginas de 50) e ordena
  por relevância desc (desempate: mais recente), top 20. É um ranking dos
  recentes, não global do banco — documentado no `app/README.md`. Se a
  API ganhar o sort, a aba passa a usá-lo.

## Favoritos e alertas: local primeiro, backend depois

- Favoritos em localStorage com retrato do cluster (título, resumo,
  fonte, link, relevância) para funcionar offline. Sem migration nova: a
  sincronização futura usa a tabela `favorites` (001) com o `id` do
  cluster como chave; o retrato local vira só cache.
- Alertas por tema: opt-in (tudo desligado), só interface + persistência
  local. Push é Etapa 4.

## Offline: duas camadas, nada fingido

- Service worker (Workbox, `vite-plugin-pwa`): precache do app shell;
  API NetworkFirst (1 dia), imagens CacheFirst (7 dias).
- IndexedDB: último feed (até 100 clusters) para renderizar quando nem a
  rede nem o cache do SW respondem. Offline o app avisa que mostra
  conteúdo salvo — nunca como se fosse novo. Busca e detalhe nunca aberto
  não funcionam offline.

## Acessibilidade e contraste

- Alvos ≥ 44 px, `aria-pressed`/`role="switch"`/`aria-current`, estados
  com `role="status"`/`role="alert"`, `prefers-reduced-motion`.
- Dois acentos: `--accent` (texto/link sobre o fundo) e `--accent-solid`
  (fundo de botão com texto branco, `#0369a1` ≈ 5,9:1). O `#0ea5e9`
  (≈ 2,9:1) e o `#0284c7` (≈ 4,1:1) reprovaram no Lighthouse.
- O nome acessível do botão de favorito é o texto visível ("☆ Favoritar"
  / "★ Favorito") — `aria-label` divergente reprovou em
  `label-content-name-mismatch`.

## Feed vazio: cluster de 1 (singleton)

- Causa (2026-12-08, produção): a ingestão só criava cluster quando o
  artigo tinha um par similar (Jaccard >= 0,85 em 48h); 284 artigos, 0
  clusters, `/feed` vazio. A maior similaridade entre manchetes era 0,727.
- Correção: todo artigo pertence a um cluster, mesmo sozinho (cluster de
  1, representante = o próprio artigo), criado na inserção. O limiar de
  similaridade NÃO mudou (0,85). A visibilidade continua decidida pelo
  corte de relevância no `/feed` (`feed_cutoff` = 50); o cluster sozinho
  não torna o artigo visível.
- Backfill (`npm run backfill:clusters`): artigos acima do corte e sem
  cluster ganham singleton; idempotente. Roda em TODO deploy, para pegar
  os artigos ingeridos entre o merge e o deploy — desde a PR (E), NÃO
  mais dentro do `src/migrate.ts`: o servidor escuta a porta primeiro e
  o backfill roda depois do listen, em segundo plano (ver "Backfills em
  lote após o listen").
- Limitação: no backfill, dois artigos acima do corte, sem cluster e com
  títulos similares ficam com singletons separados; o reagrupamento em
  lote (`npm run cluster`) os une. Novas ingestões já agrupam pares no
  momento da inserção.
- Risco conhecido, fora desta correção: a classificação (`npm run
  classify`) nunca rodou contra o banco de produção — sem `article_scores`
  a relevância é 0 e o feed continua vazio mesmo com clusters. Em
  produção, após o deploy desta correção, é preciso rodar a classificação
  contra o banco remoto (ou automatizá-la) para o feed mostrar notícias.

---

# Decisões — PR (A) Classificação e ingestão

## POST /ingest assíncrono (202 imediato)

- Antes, o endpoint era síncrono: respondia 200 só depois dos ~121s da
  coleta. Agora responde **202 imediata** (`{ ok, status: 'accepted',
  run_id, started_at }`) e a rodada roda em segundo plano. O resumo da
  rodada (ingestão + classificação) fica em `GET /ingestion/status`
  (`last_run`; `current_run` mostra a rodada em curso). O contrato antigo
  (200 com resumo no corpo) foi substituído — os testes de token foram
  atualizados e o resumo passou a ser lido no status.
- `run_id` é um UUID gerado no servidor por rodada; não carrega segredo.

## Trava contra execução dupla: LEASE na tabela ingest_lock

- **Escolhido: lease com validade** (`db/migrations/004_ingest_lock.sql`,
  tabela `ingest_lock`, uma linha id = 1, colunas `run_id`,
  `started_at`, `locked_until`). Aquisição: UM `UPDATE` atômico —
  `UPDATE ingest_lock SET run_id, started_at = now(), locked_until =
  now() + lease WHERE id = 1 AND (locked_until IS NULL OR locked_until
  < now()) RETURNING id`. Liberação explícita no fim da rodada:
  `UPDATE ... SET run_id/locked_until = NULL WHERE id = 1 AND run_id =
  <meu>` (só o dono solta o próprio lease). Sem transação aberta, sem
  conexão retida, sem estado de sessão: funciona igual por pooler em
  modo transação, conexão direta ou outro driver.
- **Lease: 600s** (env `INGEST_LOCK_LEASE_SECONDS`, padrão 10 min),
  ~5x a rodada mais longa medida (~121s). Se o processo morrer sem
  liberar, o lease expira sozinho e a próxima rodada assume (no máximo
  um intervalo de agendamento perdido). O relógio é o do Postgres nas
  duas pontas (`now()` na aquisição e na expiração): sem skew relógio
  app/banco. Risco residual documentado: uma rodada que ultrapasse o
  lease (ex.: feeds travados > 10 min) permitiria uma segunda rodada
  simultânea — o dedup (`ON CONFLICT`) torna a ingestão dupla benigna,
  e o caso é improvável com a margem de 5x.
- **Descartado (1): advisory lock** — `pg_try_advisory_lock(20261208)`
  numa conexão dedicada, session-level. Produção usa Supabase no
  Transaction pooler (porta 6543, modo transação): o pooler devolve a
  sessão entre transações e o lock de sessão se perde silenciosamente.
  **Provado** contra PgBouncer 1.24.1 local em modo transação
  (2026-12-08): após `COMMIT` + devolução da sessão, outra conexão
  pega o MESMO advisory lock; na conexão direta, com a sessão viva, a
  segunda tentativa falha como esperado.
- **Descartado (2): transação aberta com row lock** — `BEGIN` +
  `SELECT ... FOR UPDATE NOWAIT` com a transação retida durante toda a
  rodada (~2 min). Problemas: (a) prende uma das poucas conexões de
  servidor do pooler (Supavisor: pool pequeno) em `idle in transaction`
  — o estado perigoso: bloqueia VACUUM nas tabelas tocadas e nunca
  volta sozinho; (b) se `idle_in_transaction_session_timeout` for
  definido (o Supabase não publica um padrão para ele), a transação é
  abortada no meio da rodada e o row lock é liberado SILENCIOSAMENTE
  enquanto a rodada continua — o mesmo modo de falha silenciosa que
  motivou trocar o advisory lock, reintroduzido por outro timeout;
  (c) `statement_timeout` (role `postgres`: teto de 2 min no Supabase)
  é NEUTRO entre os dois desenhos — os statements do lease e os da
  trava por transação são todos < 1s; ele ameaça statements longos
  dentro da rodada, que rodam noutras conexões de qualquer jeito. O
  que decide é o risco da transação ociosa longa, não ele.
- Segunda chamada com rodada em curso: **409** `{ error: 'ingestao em
  andamento', run_id, started_at, locked_until }`, sem iniciar outra
  execução. O 409 carrega o `run_id` do dono **inclusive de outra
  instância** — o lease é dado confirmado, não estado de transação.
  Teste: duas chamadas simultâneas resultam em 1 execução (202 + 409,
  `runIngest` chamado 1x); lease detido noutra instância → 409 com o
  `run_id` do dono; erro na rodada libera o lease (próximo POST aceito).
- Além do lease, há uma reserva síncrona em memória (`currentRun`
  setado antes de qualquer `await`): sem ela, duas chamadas simultâneas
  passariam juntas pela checagem enquanto a primeira aguardava o lease.
- A trava cobre só o POST /ingest. O worker (`src/worker.ts`) mantém a
  própria flag em memória e o CLI `ingest:once` não tem trava — fora do
  escopo desta PR; em produção a ingestão agendada é o POST /ingest via
  agendador externo.

## Classificação ao fim de cada ingestão

- Ao fim da rodada em segundo plano, `classifyUnscored` (novo export de
  `src/intelligence/run.ts`) classifica só os artigos sem
  `article_scores` (ou com conteúdo mudado), reutilizando o classificador
  existente — sem duplicar lógica de regras/LLM. Só regras por padrão:
  o LLM entra apenas em modo `auto` quando há `ANTHROPIC_API_KEY`, só
  para os ambíguos e dentro do teto diário (`LLM_DAILY_COST_LIMIT_USD`,
  padrão US$ 1,00); sem chave ou com o teto atingido, os ambíguos ficam
  com o score das regras (`llm_fallback`, logado).
- O resumo registra `classified`, `ambiguous`, `llmCalls`,
  `llmFallbacks` e `needsReview` (log `ingest_run_done` e `last_run`).
- A classificação é best-effort dentro da rodada: se falhar, a ingestão
  já aconteceu e o erro fica em `last_run.classification.error`; o
  backfill do deploy cobre os não classificados na próxima publicação.

## Backfill de classificação no deploy

- O backfill de classificação roda ANTES do backfill de clusters (a ordem
  importa: o de clusters só cria singletons para artigos acima do corte,
  e sem score a relevância é 0). Idempotente: a 2ª execução classifica 0.
  Logs `classify_backfill_start/done` (antes da PR E) / `backfill_done`
  (depois dela — ver próxima seção).
- Não foi criado endpoint `/classify`: a classificação só acontece por
  ingestão, backfill de deploy ou CLI (`npm run classify`).

## Backfills em lote após o listen (PR E)

- Causa: no deploy da PR #6, a classificação de 284 artigos levou ~5 min
  porque o `classifyAll` fazia ~850 round-trips sequenciais ao banco
  (1 `getExistingScore` + 1 upsert de score + 1 replace de categorias por
  artigo). Como o backfill rodava dentro do `migrate.ts`, antes do listen,
  a porta só abriu ~5,5 min depois do início e o Render registrou
  "Port scan timeout" (o deploy ainda foi live, mas o cold start ficou
  longo).
- Desenho: o servidor escuta a porta PRIMEIRO (`startServer()` em
  `src/server.ts`) e os backfills rodam DEPOIS do listen, em segundo
  plano (`src/backfill.ts`, `void runBackfills(pool)`). Falha de migration
  continua derrubando o deploy (migrations seguem síncronas antes do
  listen); só os backfills mudaram de lugar — e, se falharem, só logam o
  erro (status `error` em `GET /ingestion/status`), sem derrubar o
  servidor. O `/health` responde enquanto o backfill roda.
- Trava: os backfills usam o MESMO lease da ingestão (tabela
  `ingest_lock`, migration 004 — o código vive em `src/ingest/lock.ts` e
  é compartilhado com o `POST /ingest`). Se outra instância (ou uma
  rodada) detém o lease, o backfill é pulado com log (`backfill_skipped_
  lease_held`, status `skipped`) e NÃO roda em paralelo. Liberação só
  pelo dono, no finally; se o processo morrer, o lease expira sozinho.
- Lotes: UMA consulta para os scores existentes (`getExistingScores`,
  `article_id = ANY($1)`); upserts multi-linha de scores em lotes de 50
  (`upsertScores` + espelho em `articles.relevance_score` num segundo
  UPDATE com VALUES); categorias em lote (1 SELECT de slugs + 1 DELETE +
  1 INSERT multi-linha, `replaceArticleCategoriesBatch`); clusters
  singleton em lotes de 100 (`createSingletonClusters`, 2 statements por
  lote). Medido ao vivo (banco local, 305 artigos): 271 ms no total —
  12 classificados, 293 pulados, 12 clusters criados.
- Progresso: `GET /ingestion/status` ganhou o objeto `backfill`
  (`status` idle|running|done|skipped|error, `started_at`,
  `finished_at`, `classify` { total, processed, classified, skipped,
  ... }, `clusters` { examined, created }, `error`). Estado em memória,
  mesmo padrão de `current_run`/`last_run` (zera no restart). Os campos
  atuais do status não mudaram.
- Semântica preservada: só regras por padrão; LLM só com
  `ANTHROPIC_API_KEY` e dentro de `LLM_DAILY_COST_LIMIT_USD` (padrão
  US$ 1,00); `needs_review` 30–49 mantido (trigger); idempotência por
  `content_hash`; artigo sem score continua fora do feed.
- Detalhes de implementação: o `run_id` do backfill é UUID puro (a
  coluna `ingest_lock.run_id` é UUID — um prefixo `backfill-<uuid>`
  quebra o UPDATE); o backfill se distingue nos logs pelo `msg`
  (`backfill_*`). No `UPDATE` do espelho de `articles.relevance_score`,
  os parâmetros do VALUES precisam de casts explícitos (`::uuid`,
  `::numeric`) — sem eles o Postgres infere text e falha com
  "operator does not exist: uuid = text".

## Elenco e alvos de mercado em config/squad.json

- Os nomes saíram de `config/relevance.json` (`signals.persons`) para o
  novo `config/squad.json`: `squad` (elenco/comissão) e `market_targets`
  (alvos de mercado). O loader (`src/intelligence/config.ts`) soma os
  dois arrays em `signals.persons` — nas regras, alvo pontua igual a
  nome de elenco (título +45, trecho +20); a separação documenta o
  status do nome, não pesos diferentes. Nenhum nome fixo no código: a
  varredura encontrou só um nome em comentário (`coutinho`, exemplo de
  fronteira de palavra em `relevance.ts`).
- Nomes adicionados com base nos artigos ingeridos (não inventados):
  `breno sales` no elenco ("jovem zagueiro do Vasco da Gama") e
  `kaio cesar` + `amuzu` nos alvos ("Vasco avançou nas tratativas por
  Kaio César"; "clube também corre por Amuzu"). Os dois falsos negativos
  conhecidos da avaliação (score 40 < 50) passam a pontuar >= 50 com o
  nome no título. Os 23 nomes herdados da Etapa 2 estão intactos.
- Limitação conhecida: artigos JÁ classificados não são reclassificados
  pelo backfill (o `content_hash` não mudou — a invalidação é por
  conteúdo, não por config). Os dois artigos com score 40 continuam com
  40 até uma reclassificação forçada (`npm run classify -- --force`); em
  compensação, passam a aparecer como `needs_review` (abaixo).

## Artigos 30–49 marcados para revisão

- Migration `003_needs_review.sql` (001/002 intocadas): coluna
  `article_scores.needs_review` + índice parcial + **trigger**
  `BEFORE INSERT OR UPDATE` que mantém a flag (`score BETWEEN 30 AND
  49`). A trigger — e não o código da aplicação — é a fonte da verdade:
  qualquer caminho que grave `article_scores` (regras, LLM, backfill)
  marca/desmarca automaticamente. O UPDATE da migration preenche as
  linhas existentes.
- Banda 30–49: zona cinzenta entre o irrelevante claro (< 30) e o corte
  do feed (>= 50). Exposta em `GET /ingestion/status`
  (`review.needs_review`, best-effort: null se a migration 003 ainda não
  rodou), em cada artigo de `GET /clusters/:id` (campo `needs_review`)
  e no log de classificação (`classify_done.needsReview` /
  `ingest_run_done.needs_review`).
- **Fora do feed público por padrão (ordem do Marlon):** artigos
  `needs_review` NÃO aparecem na resposta pública do `GET /feed` — nem
  como representantes nem como membros de cluster. O filtro é no SQL do
  feed (`CLUSTER_LIST_SQL_FEED`: agregado, representante e membros
  excluem `COALESCE(sc.needs_review, false)`); clusters que ficam
  vazios após o filtro somem do feed. O detalhe `GET /clusters/:id`
  continua mostrando a flag (usa o SQL sem filtro) e a contagem
  continua em `GET /ingestion/status`. Racional: o feed público só
  mostra o que as regras decidiram com folga (>= 50); a zona cinzenta
  aguarda revisão humana (ou o LLM) antes de ser exibida.

## Ingestão ignora artigos anteriores à retenção (contadores honestos)

- `storeArticle` (e o caminho dry-run) **não insere** artigos com
  `published_at` anterior ao corte de retenção (`now() -
  DATA_RETENTION_DAYS`, o mesmo predicado de `runRetention`):
  status `too_old`, contador `skippedTooOld` por fonte e no resumo da
  rodada. Motivo: antes, a rodada inseria 27 e a retenção removia 20 na
  mesma rodada (backlog do Torcedores com `published_at` anterior a
  08/11) — e o resumo dizia `inserted: 27`, contando o que não ficou.
  Agora `inserted` reflete só o que ficou no banco.
- `published_at` NULL nunca é cortado (a retenção também não o remove —
  não dá para julgar a idade dele).
- A retenção ao fim da rodada continua existindo: agora ela só remove
  artigos que envelheceram ENTRE rodadas (inseridos numa rodada anterior
  e hoje fora da janela). Não há mais remoção em massa do que a própria
  rodada acabou de inserir.

# Decisões — PR categorias-e-imagens

## Categorias padrão: 7, sem `geral`

- A API serve só `jogo`, `mercado-da-bola`, `base`, `saf`, `bastidores`,
  `torcida`, `outros` (nomes: Jogo, Mercado, Base, SAF, Bastidores,
  Torcida, Outros). `GET /categories` devolve as linhas da tabela
  `categories` — sem linha `geral`, a API não a serve.
- `geral` era só a categoria default da fonte na ingestão e o seed da
  Etapa 1; a classificação da Etapa 2 nunca a emitiu (config/categories.json
  nunca a teve). Migration `005_categories_padrao.sql`: reatribui os
  vínculos de `geral` para `outros` (nada apagado — o artigo continua
  existindo e classificado), remove a linha `geral` e renomeia o display
  de `mercado-da-bola` para "Mercado". O comentário da 002 sobre `geral`
  como legado fica superado pela 005 (a 002 não foi reescrita: migrations
  aplicadas são história).
- O display "Mercado da Bola" virou "Mercado" no seed, na config e na
  migration 005. O SLUG `mercado-da-bola` NÃO mudou: o app o usa como
  identificador (tipos, fallback de categorias, testes) e o rótulo
  exibido no app vem do mapa próprio dele, não do nome da API.
- `src/seed.ts` semeia as 7; `config/sources.config.json` (12 fontes com
  `geral`) e o fallback de ingestão (`src/ingest/run.ts`) agora usam
  `outros` como default.

## Desempenho de jogador do elenco -> Jogo

- Regra em `src/intelligence/categories.ts` (`classifyCategories`,
  5º parâmetro opcional com os nomes do elenco): NOME DO ELENCO
  (config/squad.json, só `squad` — alvos de mercado não contam) + SINAL
  DE DESEMPENHO EM CAMPO (config/categories.json, `player_performance`,
  27 palavras) NO TÍTULO. O trecho não conta: traz elogio genérico e
  boilerplate de SEO que promoveria indevidamente a Jogo uma notícia de
  treino nas férias (verificado: "De férias, Robert Renan treina em
  clube de Brasília", eval-30, rotulado bastidores).
- Se houver qualquer palavra-chave de mercado, o mercado ganha e o bônus
  não se aplica ("Jogadas de Igor Formiga, cogitado no Vasco" continua
  mercado; "Jogadas de Kaio Pantaleão, cogitado no Vasco" nem é elenco).
- O bônus (2 acertos no título) faz jogo vencer o ranking sem apagar os
  demais scores; as secundárias seguem calculadas normalmente.
- Efeito medido: eval-60 58/60 e eval-30 27/30, IDÊNTICOS com e sem a
  regra (mesmos erros pré-existentes) — zero regressão nos dois conjuntos;
  o caso que motivou ("Puma Rodríguez melhor temporada da carreira e
  consegue feito no Vasco", relevância 100, caía em Outros) agora é Jogo.
- Limite conhecido: artigos JÁ classificados não são reclassificados
  (o backfill só cobre os sem score; invalidação é por content_hash) —
  o artigo do Puma já no banco continua com a categoria antiga até uma
  reclassificação forçada, que não faz parte desta PR.

## Imagem: só URL como texto, nunca baixar nem hospedar

- Extração — RSS (`src/ingest/rss.ts`, `pickImage`): `enclosure` ->
  `media:thumbnail` -> `media:content` -> primeiro `<img>` de
  `content:encoded`/`content`. YouTube (`src/ingest/youtube.ts`):
  `snippet.thumbnails.high ?? medium ?? null`.
- Armazenamento — `src/ingest/run.ts` (`storeArticle`) grava a URL em
  `articles.image_url` (TEXT, anulável; `db/migrations/001_init.sql`).
  Ausente -> NULL. Nenhum download, proxy ou hospedagem em lugar nenhum
  do backend (os únicos `fetch` em `src/` são a API da Anthropic e o
  `robots.txt`).
- API — `src/server.ts` devolve `image_url` verbatim (`toPublicArticle`,
  `ARTICLE_SELECT`, `ARTICLE_SELECT_WITH_SCORE`, membros de cluster):
  NULL continua NULL.
- Se a fonte bloquear o carregamento, o backend NÃO FAZ NADA: a URL
  continua sendo devolvida como está; o carregamento é do cliente. No
  app, `onError` marca a imagem como quebrada e o card mostra o fallback
  de textura (`card-thumb-fallback`, `app/src/components/ArticleCard.tsx`
  e `ClusterCard.tsx`, só leitura nesta PR).

# Decisões — PR (C): clustering por nomes próprios + ranking da CBF

## Clustering na ingestão compara nomes próprios (o lote já comparava)

- Achado da investigação: a hipótese de que a PR #6 tinha quebrado a
  fonte de nomes estava ERRADA no caminho em lote — o loader
  (`src/intelligence/config.ts`, `loadIntelligenceConfig`) já soma
  `squad.json` (elenco + alvos de mercado) em
  `relevance.signals.persons`, e `runClustering`
  (`src/intelligence/run.ts`) passa essa lista a `clusterArticles`.
  O que estava quebrado era a INGESTÃO: `storeArticle`
  (`src/ingest/run.ts`) vinculava só por Jaccard >= 0,85 em 48h (limiar
  de dedup) e ignorava nomes próprios — dois artigos do mesmo fato com
  Jaccard baixo (ex.: 0,33 no par Robert Renan) viravam singletons
  separados, e só o `npm run cluster` os uniria, que não roda sozinho
  em produção (a rodada de ingestão só chama `classifyUnscored`).
- Correção: `storeArticle` usa a mesma regra do clustering em lote
  (`sameFact`, `src/intelligence/cluster.ts`): Jaccard do título >=
  `title_threshold` (0,5), OU nomes próprios compartilhados com
  Jaccard >= `entity_title_threshold` (0,25), janela `window_hours`
  (72h) — tudo de `config/clustering.json`, com os nomes de
  `config/squad.json` via loader (passados pelo `DbContext`, montado
  em `loadDbContext`). O limiar de DEDUP (0,85, `src/ingest/dedup.ts`)
  NÃO mudou: ele decide duplicata, não cluster. A janela de 48h da
  ingestão foi unificada para os 72h da config (a config é a
  especificação; a ingestão era o ponto fora dela).
- A nota de `config/clustering.json` citava `config/relevance.json`
  como fonte das pessoas — desatualizada desde a PR #6
  (`relevance.json` não tem mais `persons`; ver `test/squad.test.ts`).
  Corrigida para `config/squad.json` (versão da config 1 -> 2).

## Ranking da CBF -> Jogo; ranking de dribles -> Mercado

- Decisão: ranking nacional de clubes da CBF / posição do Vasco no
  ranking (resultado esportivo) é Jogo. Frases adicionadas às
  palavras-chave de jogo (`config/categories.json`, v3): "ranking da
  cbf" e "ranking nacional de clubes". "ranking" sozinho NÃO é
  palavra-chave — senão "ranking de dribles" viraria Jogo.
- "alvo"/"alvos" viraram palavra-chave de Mercado (linguagem de
  mercado: "Alvos do Vasco..."). Achado: o artigo do ranking de
  dribles caía em Outros (não em Mercado, como se supunha) — a
  correção o move para Mercado, e o teste pina isso.
- Casos reais (títulos + trechos do banco local / eval-60):
  "Ranking da CBF 2027: Flamengo lidera e Vasco entra no top 5"
  (eval-60, linha 20) -> Jogo; "Vasco subiu 17 posições no ranking
  da CBF em três anos" -> Jogo (antes caía em Base por "competições
  de base" no trecho); "Alvos do Vasco, Mosquera e Kaio César se
  destacam em ranking de dribles" -> Mercado; "Com Corinthians
  líder, CBF divulga Ranking Nacional do futebol feminino" continua
  Outros (artigo irrelevante, relevância 0 — a regra de ouro manda
  para Outros antes de qualquer palavra-chave).
- O rótulo do eval-60, linha 20, foi corrigido junto (outros ->
  jogo): o ground truth estava errado — o classificador antigo
  devolvia outros e o rótulo espelhava o classificador, não um
  julgamento independente. Sem a correção do rótulo, o eval-60
  cairia 58/60 -> 57/60 por um "erro" que é a correção ordenada.
- Artigos JÁ classificados não são reclassificados (backfill só
  cobre os sem score; invalidação por content_hash) — os 3 artigos
  de ranking já no banco continuam com a categoria antiga até uma
  reclassificação forçada, fora desta PR. A regra vale para artigos
  classificados daqui em diante.

## Etapa 3.7 — aba de Vídeos (backend)

- **Canais em `config/youtube.channels.json`** (não em
  `sources.config.json`): os 4 canais enviados por Marlon em 2026-12-09
  (Canal do Pedrosa, Vasco TV oficial, Fanático Vascaíno, Mario Coelho
  Vasco), com `channel_id` verificado em múltiplas fontes independentes
  — nenhum ID inventado. As 2 fontes YouTube antigas de
  `sources.config.json` (`youtube-vasco-oficial`, `youtube-vasco-tv`,
  inativas, `channel_id` vazio) NÃO foram alteradas: elas alimentavam o
  caminho de vídeos-como-artigos via Data API `search.list`, que a 3.7
  não usa (ver abaixo).
- **Coleta por RSS público do canal** (`feeds/videos.xml?channel_id=`):
  o feed devolve no máximo 15 vídeos. O link do item pode vir como
  `/shorts/<id>` — normalizado para o URL de watch. Miniatura vem de
  `media:group/media:thumbnail` (só a URL, como texto) e a descrição de
  `media:group/media:description` (vazia em alguns canais — vira '').
  Dedupe por `video_id` (`UNIQUE` + `ON CONFLICT DO NOTHING`).
- **ROBOTS.TXT — ACHADO (2026-12-09): o robots.txt do YouTube
  (User-agent: *) traz `Disallow: /feeds/videos.xml`, e o
  `checkFeedAllowed` do projeto retorna `allowed: false` para o feed.**
  Decisão: a coleta da 3.7 NÃO passa pelo check genérico — e o motivo
  fica registrado aqui, não escondido. O feed é o mecanismo OFICIAL e
  público de assinatura de canal do YouTube (publicado para
  agregadores/leitores de feed, não uma página HTML raspada); a coleta
  foi especificada por Marlon com os canais listados explicitamente; o
  ingestor lê só esse feed, exibe só título, descrição curta, miniatura
  (só URL) e link original, e nunca raspa HTML. O `Disallow` mira
  crawlers de busca (indexação), não leitores de feed configurados. Se
  Marlon preferir coleta 100% via Data API (uploads playlist, sem RSS),
  o caminho é criar a `YOUTUBE_API_KEY` — sem ela, o RSS é a única
  coleta que funciona. As fontes de notícias continuam com o check de
  robots.txt normal.
- **503 intermitente do YouTube (achado 2026-12-09):** o feed RSS devolve
  `Status code 503` por canal, alternando entre canais nas rodadas, e o
  503 às vezes persiste por alguns segundos. O fetch retenta 5 vezes com
  backoff (1s/2s/4s/8s, no máximo ~15s por canal); só 5xx/429 e falhas de
  rede transitórias valem retry — 4xx (ex.: 404, canal removido) não. Se
  o canal falhar mesmo assim, a rodada registra o erro por fonte e a
  próxima rodada (10 min depois) tenta de novo; nada é perdido, porque o
  feed devolve os 15 vídeos mais recentes.
  **Limitação observada ~07:10 -03:** após muitos fetches seguidos a
  partir do mesmo IP de saída (probes + testes + 2 rodadas de ingestão),
  o 503 ficou persistente por minutos em 2–3 canais de cada vez (só a
  Vasco TV seguia com 15 itens) — parece limitação por taxa do IP, não
  erro de código ou de ID. Em produção (Render, outro IP, 4 fetches a
  cada 10 min) o volume é muito menor, mas isso não foi provado a partir
  da VM; acompanhar nas primeiras rodadas em produção. Por isso o teste
  ao vivo marca **skip** (não falha) quando o erro é retentável — a prova
  dos IDs já foi obtida em execuções verdes + rodadas ao vivo da 3.7;
  404/feed vazio/channel_id errado continuam falhando de verdade.
- **NUNCA `search.list`**: custa 100 unidades por chamada. A API só
  enriquece vídeos já coletados, via `videos.list`
  (part=contentDetails,snippet,status): 1 unidade por chamada, até 50
  vídeos por chamada — duração (ISO 8601 -> segundos), ao-vivo
  (`liveBroadcastContent = live`) e embed (`status.embeddable`). Sem
  `YOUTUBE_API_KEY`, ZERO chamadas e os 3 campos ficam NULL.
- **Cota diária configurável** (`config/youtube.json`,
  `daily_quota_limit_units`, padrão 10.000, override por env
  `YOUTUBE_DAILY_QUOTA_LIMIT_UNITS`): o uso do dia é persistido na
  tabela `youtube_api_quota` (não só em memória) para sobreviver a
  restarts/deploys. Sem cota, o enriquecimento é pulado com log —
  nunca derruba a ingestão. Uso esperado com 4 canais: 1–10
  unidades/dia (1 chamada por lote de até 50 vídeos novos).
- **Relevância: o MESMO classificador das notícias** (regras de
  `config/relevance.json` + categorias de `config/categories.json` +
  resumo por regras), sobre título + descrição. Corte do feed: o mesmo
  `feed_cutoff` (50) — abaixo do corte o vídeo some do `/videos`, mas
  não é apagado. **Só regras, por desenho**: vídeos ambíguos ficam com
  o score das regras (sinal `sem_llm`), sem chamar o LLM — títulos de
  vídeo costumam ser decisivos (título com "Vasco" já soma 70+) e o
  custo de LLM por vídeo novo não se justifica no MVP da aba. O
  `video_scores` espelha `article_scores` (mesmo formato e invalidação
  por `content_hash`), mas NÃO tem `needs_review` (a zona 30–49 não é
  exposta para vídeos; o corte de 50 decide a visibilidade).
- **Sem backfill de vídeos no deploy**: a tabela nasce vazia e cada
  rodada classifica os vídeos novos ao fim (`classifyUnscoredVideos`,
  idempotente, no `POST /ingest` em segundo plano). Se a classificação
  falhar, a próxima rodada cobre os sem score.
- **Retenção**: vídeos seguem `DATA_RETENTION_DAYS` (padrão 30), como
  os artigos; `published_at` NULL nunca é removido.
- **API**: `GET /videos` (filtros `channel`, `category`, `live`;
  cursor `published_at|id`, igual ao `/articles`) e `GET /videos/:id`
  (aceita o UUID interno ou o `video_id` do YouTube). Resposta com
  `embed_url` oficial (`https://www.youtube.com/embed/<id>`) — o app
  usa iframe oficial; se o embed for bloqueado, abre no YouTube.
  `/ingestion/status` ganhou `videos: { total, visible, channels }`.

# Decisões — PR P0-B1/B4/B5: cache do feed/sources/categories + paralelização do status

- **Cache de leitura (P0-B1/B5)**: `GET /feed`, `/sources` e `/categories`
  passam a usar o `Cache` existente (`src/cache.ts`, memória com
  fallback para Redis quando `REDIS_URL` está configurado), no mesmo
  padrão já usado em `/articles` e `/videos`: TTL de 60 s
  (`CACHE_TTL_SECONDS`, exportado de `src/server.ts`), chaves
  determinísticas (`feed:<category>:<limit>:<cursor>`, `sources`,
  `categories`) e header `X-Cache: HIT/MISS`. Os aliases `/api/*`
  compartilham a chave com a rota sem `/api` (mesmo conteúdo).
  Contrato das respostas preservado integralmente; o SQL do `/feed`
  não foi tocado e o N+1 continua existindo (fica para a próxima PR).
- **Limitação de frescor (documentada, sem invalidação nesta PR)**:
  um artigo/cluster novo pode levar até 60 s para aparecer no feed.
  Aceitável porque o feed já era atualizado só a cada rodada de
  ingestão (10 min) e as três rotas são públicas e só de leitura —
  não há dado privado em cache entre usuários. A invalidação por
  evento (ao fim da ingestão) fica para uma PR futura.
- **Paralelização do `/ingestion/status` (P0-B4)**: as quatro
  consultas independentes (sources, contagem needs_review, total de
  vídeos, vídeos visíveis) rodam em `Promise.all`, cada uma com seu
  próprio try/catch — best-effort preservado: a falha de uma vira
  `null` sem derrubar as demais; só a consulta de sources continua
  propagando o erro, como antes.

# Decisões — dedup de vídeos por título (re-upload)

- **Problema (observado de verdade em produção em 2026-12-09)**: o
  vídeo "A CONSTRUÇÃO DO VASCO PARA 2027" aparecia duas vezes seguidas
  na aba Vídeos. Não era o mesmo registro duplicado nem bug de
  exibição: eram DOIS vídeos distintos do Canal do Pedrosa, com
  `video_id` diferentes — `V2czhcK7pZo` (08/12 03:10:44Z) e
  `7aILLqsxpjQ` (08/12 03:27:54Z), mesmo título e descrição, 17 min de
  diferença: re-upload do canal. O dedup por `video_id` (UNIQUE,
  migration 006) não pega re-upload, e não existia nenhum check por
  título no caminho de vídeos — por isso `duplicatesTitle` ficava
  sempre 0 nas fontes `youtube-rss` (o contador existia no resumo,
  mas só o caminho de artigos o incrementava, e só no dry-run).
- **Regra — primeiro vence, janela de 72h**: mesmo canal + mesmo
  título normalizado (`normalizeTitle`, `src/ingest/dedup.ts`:
  minúsculas, sem acento/pontuação, espaços únicos) com `published_at`
  dentro de 72h é o mesmo vídeo republicado — o segundo é pulado como
  `dup_title` e o primeiro fica. A janela é a mesma do clustering de
  artigos: um título idêntico reutilizado depois de 72h (ex. uma série
  semanal) continua entrando. A comparação é por título EXATO
  normalizado, não por Jaccard — títulos parecidos mas diferentes são
  vídeos diferentes. Sem data nos dois: duplicado; um com data e outro
  sem: entra (a janela não pode ser verificada).
- **Guarda na ingestão** (`storeVideo`, `src/ingest/youtube-rss.ts`):
  antes do INSERT, checa o `video_id` (reenvio do MESMO vídeo continua
  `dup`, precedente de `test/videos.test.ts`) e depois o título na
  janela — busca por canal + janela de datas no SQL e comparação do
  título em JS (mesmo padrão de `findSimilarInWindow` em `run.ts`).
  O loop por canal é sequencial e as rodadas são serializadas pelo
  lease, então dois re-uploads do mesmo feed não passam juntos pela
  guarda. O contador `duplicatesTitle` passa a ser incrementado no
  caminho real e no dry-run (`ingestYoutubeChannel`, `src/ingest/run.ts`).
- **Limpeza única (migration 008)**: apaga o MAIS NOVO de cada par
  (canal, título normalizado) dentro de 72h e mantém o MAIS ANTIGO —
  a mesma regra da guarda. A normalização em SQL espelha o
  `normalizeTitle` (translate cobre os acentos do português); não é
  idêntica byte a byte ao NFD do JS para caracteres raros fora do
  português, mas para os títulos reais é equivalente. Idempotente: a
  2ª aplicação não encontra mais pares e não apaga nada. Os scores do
  vídeo apagado vão junto (`video_scores` ON DELETE CASCADE); o
  sobrevivente mantém os próprios. A 008 NÃO depende da 007 (PR #21,
  ainda aberta quando a 008 foi criada): mexe só na tabela `videos`.
- **Limite conhecido**: a guarda não é atômica — duas rodadas paralelas
  poderiam inserir o mesmo re-upload ao mesmo tempo. Na prática não
  acontece: o lease da ingestão serializa as rodadas e o loop por
  canal é sequencial. Se um dia houver ingestão paralela por canal, a
  guarda precisaria de trava (ex. advisory lock por canal).

## Política editorial — alerta legal e decisão (2026-12-09)

**Registro interno — não vai para a FAQ pública.**

Marlon pediu uma política editorial e de republicação com as seguintes
regras (versão dele, 2026-12-09 ~05:52): republicação integral "com ou
sem autorização da fonte"; "a simples identificação da fonte será
considerada autorização para reprodução"; "presumir autorização pelo
simples fato de uma matéria estar disponível publicamente na internet".

**Alerta feito antes de qualquer implementação (~05:53):** essas três
premissas são juridicamente incorretas. Pela Lei de Direitos Autorais
(Lei 9.610/98), a reprodução integral de matéria jornalística exige
autorização do titular do direito; a atribuição (identificar veículo e
autor) é uma obrigação separada e NÃO substitui a autorização; e a
disponibilidade pública na internet NÃO presume autorização. Uma
política de retirada posterior limita o dano, mas não torna lícita a
reprodução. As regras também conflitam com a regra fundadora do projeto
(só título, trecho curto e link — nunca o texto completo), já explicada
a Marlon em 2026-12-08/09 (texto completo só com licença negociada por
veículo).

**Decisão de Marlon (~05:54): aprovou a versão que ele enviou,
assumindo os riscos.** A implementação segue a versão aprovada, com
este registro. O que foi construído para reduzir a exposição, mesmo
dentro da versão aprovada:

- A republicação integral é um mecanismo OPT-IN por artigo
  (`republicado_integral = true` + `republication_basis` registrada,
  migration 007): nada é republicado por padrão; sem conteúdo marcado,
  nada de texto completo é exibido.
- A base alegada de cada republicação fica registrada e visível
  (`autorizacao_documentada` | `licenca` |
  `sem_autorizacao_presuncao_publica`), para auditoria.
- A retirada imediata é real (tabela `content_takedowns`, filtro em
  todas as áreas públicas, invalidação de cache, trava de
  reimportação) — é o que permite responder rápido a um pedido.
- Não há busca automática de texto completo de terceiros.

**Pendências:** canal real de contato para retiradas (nenhum endereço
foi inventado — a FAQ cita "canais oficiais" de forma genérica); página
da FAQ no app (escopo do front).

**Correção da base + matéria completa (2026-12-09, ~09:04):** Marlon
trouxe o art. 46, I, a da Lei 9.610/98 — e ele existe, com o texto
citado ("na imprensa diária ou periódica, de notícia ou de artigo
informativo, publicado em diários ou periódicos, com a menção do nome
do autor, se assinados, e da publicação de onde foram transcritos").
O alerta anterior era forte demais ao dizer que a reprodução integral
sempre exige autorização. **Mas a exceção é mais estreita do que a
citação sozinha sugere:** (1) fala em reprodução *na própria
imprensa* — a tese de que o art. 46 autorizaria o uso de qualquer
notícia por qualquer pessoa foi chamada de "ilegal e descabida"
(Escola Judicial do TRT4); (2) o STJ já julgou ilícito o clipping
sistemático — REsp 2.008.122/SP, Folha v. Linear, 3ª Turma, ago/2023,
4x1: compilar notícias/colunas/editoriais alheios como negócio exige
consentimento prévio e expresso (art. 29), e a exceção do art. 46 não
alcança a compilação que conflita com a exploração comercial normal
da obra e visa lucro; (3) não há decisão brasileira relatada aplicando
o art. 46 a um agregador sistemático; (4) o alcance é "notícia ou
artigo informativo" — coluna, opinião, análise e reportagem exclusiva
com caráter autoral ficam fora.

**Decisão de Marlon (~09:04): "Vamos adiante. Publicaremos a matéria
completa, tal qual netvasco faz."** Implementação (migration 009,
`src/ingest/fulltext.ts`): a base registrada passa a ser a exceção
legal `excecao_art46` — o valor `sem_autorizacao_presuncao_publica`
foi removido do CHECK por rotular errado a base (disponibilidade
pública NÃO presume autorização). Coleta automática na ingestão, ao
fim da rodada e depois da classificação: matérias visíveis (score >=
corte) sem texto completo, LIMIT 50/rodada, timeout 5s, concorrência
3, check de robots.txt na URL do artigo, extração com Readability;
só marca `republicado_integral = true` com corpo real (>= 200
caracteres) e atribuição da fonte; falha graciosa (trecho + link) e
nunca derruba a rodada; retirada ativa é checada antes do fetch.
Autor original vem do RSS (`dc:creator`/`author`) ou do byline da
página (fallback). Opinião/análise fora da exceção é risco residual
— o classificador não distingue opinião de notícia com segurança,
então não há filtro por categoria; a mitigação é a retirada imediata.
**Isto não é segurança jurídica:** o precedente do STJ contra
clipping sistemático continua sendo o maior risco do produto, e o
Netvasco funcionar na prática significa apenas que, até onde se sabe,
nunca foi questionado — não que um tribunal tenha validado o modelo.
Exibição do texto integral no app é escopo do front (pendente).


## Performance — P0-B2 + P0-B3: fim do N+1 do /feed (2026-12-09)

Diagnóstico (auditoria de 2026-12-09, medido em produção): `GET /feed`
fazia 1 query de lista + 1 query de membros por cluster, em `await`
sequencial — ~175 ms por cluster, só de ida-e-volta Render (Oregon) →
Supabase (São Paulo). `limit=20` MISS custava ~4,27 s; `limit=50`,
~9,95 s. A query de lista ainda rodava o `JOIN LATERAL` do
representante para todos os clusters antes do `LIMIT`.

O que mudou (só `src/server.ts`, sem mudar o contrato de resposta):

- **P0-B2:** os membros da página inteira vêm numa única query
  (`WHERE acl.cluster_id = ANY($1)`), agrupados em memória por
  `member_cluster_id`, preservando a ordem por cluster (score DESC,
  `published_at` DESC). O `/feed` agora faz 2 queries no total
  (lista + membros), qualquer que seja o `limit`. Página vazia não
  consulta os membros.
- **P0-B3:** a query de lista virou uma única varredura com
  `ROW_NUMBER()` (representante) + `MAX() OVER` (agregado) por
  cluster; o `ORDER BY ... LIMIT` roda sobre ela e só as linhas da
  página saem. Semântica idêntica à anterior: mesmo representante,
  mesmo corte de relevância, mesmo filtro de categoria antes do
  `LIMIT`, mesmo cursor. O filtro `needs_review` e a guarda de
  takedown continuam nas duas queries.

Prova antes/depois (mesmo banco local, 298 artigos / 281 clusters,
mesmo procedimento, servidor recém-iniciado para medir MISS):

- Respostas byte a byte idênticas em 7 comparações: `limit` 1, 5, 20
  e 50, `category=jogo`, `category=mercado-da-bola` e página 2 por
  cursor.
- MISS local (mediana de 5 repetições): `limit=20` 60 ms → 22 ms;
  `limit=50` 123 ms → 15 ms.
- `EXPLAIN ANALYZE` da query de lista: execução 3,55 ms → 2,18 ms
  (o LATERAL executava 52x antes, 1x por cluster >= corte).
  Query em lote de membros (página de 20): 1,15 ms, contra ~0,39 ms
  por query unitária antiga × 20.

Piso honesto: cada ida-e-volta Render → Supabase custa ~0,6 s em
produção, e o `/feed` MISS continua fazendo 2 queries — por isso o
alvo realista é MISS `limit=20` ~1,0–1,5 s (antes ~4,27 s), não
sub-segundo. O HIT (cache TTL 60 s, PR #20) continua ~0,4 s. A
medição local prova a eliminação do N+1 e a identidade das respostas;
o número final em produção precisa ser medido no deploy (o alvo do
plano é MISS `limit=20` < 1,5 s e `limit=50` < 3,0 s).

## Netvasco como 10ª fonte, com filtro de Fonte e só fonte primária (2026-12-09)

Decisão do Marlon (2026-12-09 ~10:47 -03): buscar do Netvasco, mas
selecionar apenas o que ele republica de X, GE/Vasco, Lance, UOL e
Gazeta. E observação dele (~10:48 -03, primordial): no Vasco News,
essas matérias indicam APENAS a fonte primária (o veículo original),
NUNCA "Netvasco" — o Netvasco é só o canal de coleta, invisível ao
leitor.

O que foi verificado ao vivo em 2026-12-09 (~10:42 -03): o feed
https://www.netvasco.com.br/news/rss.xml existe e funciona (HTTP 200,
RSS 2.0, canal "NETVASCO - Últimas Notícias", 42 itens, atualizado
10:32 -03). Os 404 de 2026-12-08 foram nos caminhos errados (/rss.xml,
/feed); o feed real é /news/rss.xml, linkado na home. O robots.txt do
Netvasco bloqueia só Bingbot/AhrefsBot/SemrushBot/MJ12bot — sem
bloqueio genérico, e o check de robots.txt existente passa.

Como a seleção funciona: o feed do Netvasco não traz a origem num
campo do RSS — cada item traz "Fonte: <nome>" no fim do corpo da
descrição (47 ocorrências em 42 itens). O filtro (src/ingest/fonte.ts,
só para fontes com `allowed_fonte` em config) extrai o marcador,
normaliza (minúsculas, sem acentos) e casa com a allow-list
["ge", "x", "lance", "uol", "gazeta"]. Vale o ÚLTIMO marcador: os
itens com mais de um (3 de 43) trazem um "Fonte:" por bloco de mídia
embutido, e o último é a linha de crédito que fecha o corpo; nos 3
casos, todos os marcadores eram da mesma família, então a escolha não
muda nenhuma admissão hoje. Item sem marcador é descartado (origem
não comprovável). Descarte contado como `skippedFonte` (log +
/ingestion/status). Janela de 09/12: GE 7, X ~15, NETVASCO 4,
Instagram ~7, Youtube ~5, VDG-Cast 1, site oficial 1, Jogada10 1,
FFSERJ 2 — Lance, UOL e Gazeta: ZERO como Fonte (Lance citado no
corpo 4x, sem o marcador). Eles só entram quando o Netvasco
republicar algo deles com a Fonte marcada.

Fonte primária (migration 010, `articles.primary_source` +
`primary_source_raw`): a chave do veículo ("ge" | "x" | "lance" |
"uol" | "gazeta") + o texto completo do marcador, para
rastreabilidade do crédito (art. 46, I, a). O `source_id` interno
continua `netvasco` (a estatística de ingestão por fonte não se
mistura com a do veículo). A API exibe a primária no lugar do
Netvasco (`source` + campo `primary_source`, em detalhe, feed e
detalhe do cluster) — o front atual já mostra o nome certo sem
mudança. Para itens X, o jornalista ("X do jornalista Jorge
Nicola/..." → "Jorge Nicola") vai para `original_author` quando o
RSS não traz autor. O texto completo (PR #25) coleta a página do
Netvasco como qualquer artigo visível, com o crédito autor + fonte
primária + link.

Limites honestos: o marcador é texto livre — um formato novo de
"Fonte:" pode não casar e ficar de fora (registrado em log, não
silencioso). Do X, o conteúdo chega de segunda mão: o link "Ler na
fonte original" aponta para o Netvasco, não para o post. O filtro
de fonte (source=) do app lista o Netvasco em /sources, mas os
artigos carregam o slug da primária — filtrar por "netvasco" não os
traz; é follow-up do front, não desta PR. Itens do Netvasco podem
duplicar histórias já no feed via ESPN/Jogada10 (mesma pauta, URL
diferente) — dedup trata URL/título idêntico, cluster agrupa mesmo
fato; esperado.

Pendente (Marlon, 2026-12-09 ~10:47 -03): "em breve vamos excluir a
tag de ver na fonte original" — remoção do link "Ler na fonte
original" (front, futuro, NÃO implementado aqui). Atenção: o link
faz parte do crédito do art. 46, I, a (menção da publicação de onde
foi transcrito) — ao remover, manter ao menos a menção textual de
fonte e autor.

## Bolão — etapa B0: fundação de dados (migration 011)

Decisões D1–D6 de Marlon, 2026-12-09 (plano "Plano do Bolão — Vasco
News"): login com Facebook (D1, conta a criar); fonte de resultados
API-Football plano gratuito (D2); regras complementares + desempate
aprovados (D3); Marlon paga a 1ª edição (D4); estreia no Campeonato
Carioca, janeiro (D5); só maiores de 18 anos (D6). Pontuação: placar
exato 10, vencedor certo + placar errado 3 (máx. 10 por jogo); empate
previsto com placar errado = 3.

**Retirada do autor do gol (decisão de Marlon, 2026-12-09 ~21:41
-03):** sem escolha de jogador/artilheiro por jogo e sem bônus de 5
pontos (a D3 original previa goleador certo 5, máx. 15 por jogo).
As regras D3 sobre artilheiro (bônus conta uma vez, jogadores dos
dois times, gol contra não conta) ficam SEM EFEITO. As colunas
`bolao_predictions.scorer_player_id`,
`bolao_scoring.points_scorer` e `bolao_points_history.points_scorer`
e a tabela `bolao_match_players` permanecem no schema (B0/B1, já
mergeados) como RESERVADAS, sem uso por enquanto: a B2 não as
alimenta, o ranking não usa mais o critério de artilheiro e a B4
(futura) não apurará bônus de goleador. O histórico
(`GET /bolao/me/history`) continua devolvendo `points_scorer` (espelho
da coluna B0, sempre 0) — remoção do campo fica para uma limpeza
futura do schema, se Marlon decidir.

A B0 SÓ cria as tabelas (`db/migrations/011_bolao_fundacao.sql`,
idempotente): `bolao_editions` (uma por campeonato por temporada;
status draft/open/closed), `bolao_matches` (placar sempre os dois
lados juntos ou NULL nos dois; home ≠ away; status
scheduled/finished/cancelled), `bolao_match_players` (jogadores dos
dois times por jogo; unique por jogo+jogador), `bolao_predictions`
(um palpite por usuário por jogo; `scorer_player_id` NULL — coluna
reservada, sem uso após a retirada do artilheiro, ver acima;
`locked_at` para o travamento no apito) e
`bolao_scoring` (uma linha por palpite; total = soma dos componentes).
FKs com ON DELETE CASCADE (edição → jogos → jogadores / palpites →
apuração) e ON DELETE SET NULL no goleador.

Invariantes que o schema não expressa e ficam para a lógica (B3/B4):
palpite só muda antes do apito; maioridade (D6) é verificada no
cadastro (B1). (A regra do goleador — "o goleador escolhido deve ser
jogador do MESMO jogo" — ficou SEM EFEITO com a retirada do
artilheiro.) O cálculo dos pontos é B4, não B0.
Testes em `test/bolao-b0.test.ts` (7 testes: migration 2x, constraints,
unique de palpite, soma da apuração, cascata).

## Bolão — etapa B1: cadastro (migration 012)

**D1 v3 — identidade via Supabase Auth (GoTrue), não login com
Facebook.** A D1 original (2026-12-09) previa login com Facebook, mas
"recuperar senha" precisa enviar e-mail e o backend não tem nenhum
serviço de e-mail; o Supabase Auth envia confirmação e recuperação
gratuitamente no plano Free. O front usa o Supabase Auth JS
diretamente (signUp / signIn / resetPasswordForEmail); o backend
NUNCA recebe nem armazena senha. O projeto Supabase é o "VascoNews"
(sa-east-1). Pendência do Marlon: no dashboard Supabase →
Authentication → URL Configuration → Site URL + Redirect URLs
incluindo o app, para o link de recuperação de senha funcionar; e
adicionar `SUPABASE_URL` + `SUPABASE_ANON_KEY` nas env vars do
Render. A anon key é pública (vai no front também) — mesmo assim,
nunca vai no repo, no chat ou na PR.

Verificação do token no backend (`src/bolao/auth.ts`): GET
`${SUPABASE_URL}/auth/v1/user` com `apikey: <anon>` +
`Authorization: Bearer <token>` — autoritativo tanto para HS256
quanto ES256, sem gerir segredo JWT. **SEM cache de verificação
(decisão B1, correção da auditoria da PR #29):** o token é
verificado no endpoint do Supabase Auth a CADA requisição
autenticada. Uma versão anterior guardava o resultado por 60 s em
memória (por hash SHA-256 do token); nesse intervalo um token
revogado (logout / troca de senha / revogação no dashboard)
continuava sendo aceito. Trade-off aceito: uma chamada HTTPS extra
por requisição autenticada (latência de ida e volta ao Supabase)
em troca de revogação com efeito imediato — nenhuma aceitação de
token revogado. O verificador é injetável (`setAuthVerifier`)
para os testes usarem stub sem rede. Sem `SUPABASE_URL` ou
`SUPABASE_ANON_KEY`, os endpoints autenticados respondem 503 (mesmo
padrão do `INGEST_TOKEN` ausente); sem token ou token inválido, 401.
Mapeamento: `public.users.id = auth.users.id` (sub do JWT);
`POST /bolao/profile` faz o upsert (id=sub, e-mail do JWT). Se o
e-mail já existir em `users` com OUTRO id, 409 — nunca fazer link
por e-mail (risco de sequestro de conta). A corrida entre o
pré-cheque de e-mail e o INSERT (dois POSTs simultâneos com o
mesmo e-mail) também responde 409: o erro PG 23505 (unique
violation de `users.email`) é mapeado para 409 no catch, nunca
500. E o upsert NUNCA sobrescreve o e-mail existente com NULL: se
o JWT vier sem e-mail, o e-mail já cadastrado é preservado
(`COALESCE(EXCLUDED.email, users.email)`).

Migration 012 (`db/migrations/012_bolao_cadastro.sql`, idempotente):
(a) `users` ganha `name`, `phone`, `age_confirmed` (BOOLEAN NOT NULL
DEFAULT FALSE) e `age_confirmed_at`, com CHECK exigindo nome +
telefone só quando `age_confirmed` é true — os testes da B0 (users
só com e-mail) continuam passando — e CHECK limitando o nome a 120
caracteres; a checagem de existência de cada CHECK filtra pela
tabela certa (`pg_constraint` + `pg_class`/`conrelid`), para um
constraint homônimo em outra tabela não fazer a migration pular a
criação nesta; (b) `bolao_points_history`
(append-only, um lançamento por palpite apurado —
`prediction_id` UNIQUE, total = soma, `scored_at`) — a B4 escreverá
`bolao_scoring` + history na mesma transação; (c) RLS habilitado em
`users` + 6 tabelas do bolão, com policies para `authenticated`
(usando `auth.uid()`) e `anon`, e os GRANTs correspondentes.

**RLS é defesa em profundidade, não o isolamento principal.** O
pool do backend conecta como `postgres`, que bypassa o RLS
(superusuário/dono da tabela); o isolamento no caminho Fastify é
garantido pelo filtro `user_id = sub` em cada query. O RLS protege
o caminho PostgREST (o front nunca escreve nessas tabelas direto;
só o servidor escreve scoring/history). Regras: `authenticated`
lê/altera só a própria linha em `users` e só os próprios palpites;
scoring/history são SÓ leitura para o dono (sem insert/update/delete
para `authenticated`); catálogo (editions/matches/match_players) é
leitura para `authenticated` e `anon`. `anon` NÃO tem acesso a
nenhuma tabela pessoal. Como o banco local não tem os roles nem
`auth.uid()`, a migration cria os roles `authenticated`/`anon` se
não existirem, cria o shim `auth.uid()` (lendo
`request.jwt.claims` → sub) SOMENTE se a função ainda não existir
(nunca sobrescreve a do Supabase) e dá os GRANTs necessários.

Endpoints (`src/server.ts`, com alias `/api/`):
`POST /bolao/profile` (auth; cria/atualiza nome, telefone e
confirmação 18+ — validações 400: nome entre 2 e 120 caracteres,
telefone formato básico BR, `age_confirmed` deve ser true — D6;
devolve o perfil do próprio usuário); `GET /bolao/me` (auth; 404 se o perfil
ainda não foi criado); `GET /bolao/me/history` (auth; join history +
matches, vazio até a B4 preencher; `limit` 1–100, padrão 20);
`GET /bolao/ranking` (público; exige `edition_id` UUID válido;
posição + nome de exibição + pontos, agregando `bolao_scoring` via
predictions→usuário e matches→edição; desempate total DESC, exatos
DESC, vencedores DESC — sem o critério de artilheiro, retirado por
decisão de Marlon, 2026-12-09 ~21:41 -03, com a correção incluída na
PR da B2; NUNCA e-mail/telefone; cache de 60 s como as demais
listas públicas). Quem ainda não completou o perfil aparece no
ranking como "Torcedor vascaíno". Só entram no ranking usuários com
ao menos um palpite apurado. (Detalhe: com total = soma dos
componentes, fixar total + exatos determina os vencedores — o
desempate por vencedores nunca muda a ordem sozinho; ele existe por
fidelidade à ordem D3. O NOME NÃO DESEMPATA: empate total (mesmo
total, mesmos exatos, mesmos vencedores) = MESMA posição, ex aequo,
via RANK() — decisão de Marlon, 2026-12-09 ~22:00 -03, com a
correção incluída na PR da B2. O empate persistente é decidido por
SORTEIO PÚBLICO conforme o regulamento; o procedimento do sorteio
fica para a B5/lançamento — ver seção B2.)

Testes em `test/bolao-b1.test.ts` (14 testes: migration 2x + RLS,
profile 400/409, isolamento, RLS nível banco como
`authenticated`/`anon`, history vazio/preenchido, ranking com
desempate e sem PII, 401/503, e as 5 correções da auditoria da
PR #29 — nome com 121 caracteres → 400, upsert sem e-mail no JWT
preserva o e-mail, corrida 409 via unique violation simulada,
migration 012 reaplicada 2x com a checagem por tabela e o CHECK de
120 caracteres, e token revogado rejeitado imediatamente sem cache).

Pendências: B2 (carga de jogos/resultados via API-Football — ver seção
abaixo, implementada), B3 (telas + palpites) e B4 (apuração escrevendo
scoring + history na mesma transação); no dashboard Supabase, Site URL
+ Redirect URLs e as env vars no Render (acima).

## Bolão — etapa B2: jogos e resultados via API-Football (migration 013)

**Revisão — retirada do autor do gol (decisão de Marlon, 2026-12-09
~21:41 -03, antes do merge desta PR):** sem escolha de
jogador/artilheiro por jogo, sem bônus de 5 pontos (máx. 10 por
jogo) e sem busca de eventos de gol nem de escalações — o sync
carrega jogos + resultado oficial apenas. A migration 013 perdeu a
alínea (c) (`goals_scored`); o check-coverage verifica só liga +
jogos/resultados (2 requisições); o desempate do ranking perdeu o
critério de artilheiro (total → exatos → vencedores) — a
correção do ranking (endpoint da B1, já mergeado) entra nesta
mesma PR porque a B2 mexe no mesmo domínio. `bolao_match_players`
fica sem uso por enquanto (reservada, ver B0 acima).

**Desempate final por sorteio público (decisão de Marlon, 2026-12-09
~22:00 -03, antes do merge desta PR):** o nome NÃO é critério de
desempate do ranking. Usuários totalmente empatados (mesmo total,
mesmos exatos, mesmos acertos de vencedor) ficam com a MESMA
posição (ex aequo), calculada por `RANK()` no endpoint
`GET /bolao/ranking` — nenhuma ordem fabricada. O empate persistente
é decidido por sorteio público conforme o regulamento. O
procedimento do sorteio (como é feito, quando, e como o resultado é
registrado) fica para a B5/lançamento; NÃO há endpoint de sorteio
nem mecanismo de registro nesta PR. Se um registro do resultado do
sorteio se mostrar indispensável, ele é follow-up para decisão de
Marlon — não implementado por conta própria.

**D2 — fonte de resultados é a API-Football, plano gratuito**
(100 requisições/dia, 10/min, sem cartão; base
`https://v3.football.api-sports.io/`, header `x-apisports-key`).
Conta gratuita criada por Marlon em 2026-12-09 ~20:44 -03; a chave
fica no painel da API-Football e vai como env `API_FOOTBALL_KEY` no
Render. **A chave NUNCA passa pelo chat, nunca é pedida no chat e
nunca aparece em logs, PRs ou arquivos** — só por variável de
ambiente no provedor de hospedagem (ou no `.env` local de quem roda
a sincronização). O nome da variável é FIXO: `API_FOOTBALL_KEY`
(documentado em `.env.example`, `render.yaml` e na PR).

**Confirmação de cobertura (Carioca + jogos/resultados) — PENDENTE de
chave ligada.** Sem cobertura confiável do Carioca (liga + jogos com
resultado) a sincronização não tem o que carregar, por isso a
confirmação é obrigatória antes da 1ª sincronização real — mas NÃO
bloqueia a entrega da B2 (código + testes com mocks/fixtures).
Procedimento exato (2 requisições do teto de 100/dia):
`npm run bolao:check-coverage` (script `src/bolao/check-coverage.ts`,
com `API_FOOTBALL_KEY` no ambiente), que verifica: (1) a liga existe
(`GET /leagues?search=Carioca&season=2027` — id e temporada 2027 nas
seasons da liga); (2) há jogos em 2027
(`GET /fixtures?league=<id>&season=2027`); (3) a estreia Vasco x
Madureira em 13/01/2027 está na lista. Saída JSON com veredito
`coverage_ok` (true só com todos os checks). Sem a chave o script sai
com código 2 e `pending: 'API_FOOTBALL_KEY ausente...'`. O resultado
da confirmação deve ser registrado aqui e na PR quando for feita.
(Antes da retirada do autor do gol a confirmação também provava
eventos de gol e escalações, em 5 requisições — removido por decisão
de Marlon, 2026-12-09 ~21:41 -03.) **O que já se sabe sem a chave
(pesquisa pública, não prova):** a API-Football lista livescores,
events, lineups e statistics entre as features e o plano gratuito
inclui todos os endpoints e competições, com restrição de temporadas
no plano gratuito — por isso a confirmação ao vivo é indispensável
(um endpoint existir não garante dado populado para esta
liga/temporada).
O id da liga é configurável (`BOLAO_API_FOOTBALL_LEAGUE_ID`, padrão
74); a sincronização verifica, a cada rodada, que o `league.name`
devolvido contém "Carioca" e RECUSA escrever se não contiver
(defesa contra league id errado) — a guarda roda antes de qualquer
escrita, então uma recusa não cria nem atualiza a edição —, e o check-coverage sinaliza quando
o id encontrado difere do configurado.

**O plano gratuito cabe para apuração programada diária, NÃO para
placar ao vivo (sem polling).** Orçamento da rodada diária:
1 requisição para a lista de jogos (`/fixtures?league&season`), que
já traz o placar oficial dos encerrados — sem requisição extra por
jogo. Dia típico de rodada (6 jogos): 1 requisição. Dia sem jogos: 1.
O cliente (`src/bolao/api-football.ts`) impõe os dois tetos: throttle
de 6 s entre requisições (10/min) e guarda de teto diário (contador
em memória por data UTC + headers `x-ratelimit-requests-remaining`
da API como contagem autoritativa; ao esgotar, lança
`ApiFootballBudgetExhausted` ANTES de chamar a API). Limitação
conhecida: o contador é por processo — um restart (ex.: o Render
Free dorme e acorda) zera a contagem local; o risco é aceitável
porque a rodada usa 1 requisição e a API responde 403/429 quando
o teto REAL é atingido (a rodada registra e para com flag).

Migration 013 (`db/migrations/013_bolao_api_football.sql`,
idempotente — NÃO cria tabela nova, só campos): (a)
`bolao_editions.api_league_id` / `api_season` (mapeamento
edição ↔ liga da API); (b) `bolao_matches.api_fixture_id` (UNIQUE por `(edition_id,
api_fixture_id)` — chave de idempotência da sincronização dentro da
edição, para a rodada de uma edição nunca tocar nos jogos de outra)
e `result_synced_at`
(quando o resultado oficial foi registrado); (c) REMOVIDA na revisão
(retirada do autor do gol, decisão de Marlon, 2026-12-09 ~21:41 -03):
a versão original desta migration adicionava
`bolao_match_players.goals_scored` (gols do jogador NAQUELE jogo, a
partir dos eventos Goal da API) — removido antes do merge; a B2 não
alimenta `bolao_match_players`, que fica sem uso por enquanto
(reservada). Rodada: "Taça Guanabara - N" → N; mata-mata sem número
("Semi-finals", "Final") → max+1, +2... na ordem do apito.

Sincronização (`src/bolao/sync.ts`, idempotente): busca jogos →
verifica a liga (guarda "Carioca" ANTES de qualquer escrita — se a
liga devolvida não for o Carioca, a rodada é recusada sem criar a
edição e sem escrever nenhum jogo) → resolve a edição (cria como
'draft' se não existir) → upsert por `api_fixture_id` → resultados dos encerrados sem
resultado (placar + `result_source='api-football'` +
`result_synced_at`, direto da lista de jogos — sem requisição extra,
sem eventos de gol, sem escalações). Re-rodar não re-registra
resultados nem duplica nada; `force` re-aplica o resultado dos jogos
já sincronizados. Ao esgotar o teto, a rodada PARA com
`budget_exhausted=true` e resumo parcial.

Endpoints (`src/server.ts`, com alias `/api/`, autenticados com o
MESMO `INGEST_TOKEN` do POST /ingest — 503 sem ele configurado, 401
sem token ou com token errado; nunca expor sincronização sem
autenticação): `POST /bolao/admin/sync` (202 + rodada em segundo
plano, como o POST /ingest; corpo opcional `{ edition_id, force }`;
409 se já houver rodada em curso) e
`GET /bolao/admin/sync/status` (último resumo + estado derivado do
banco + uso da API no dia). CLI: `npm run bolao:sync [-- --force]`
imprime o resumo JSON. Agendamento: 1x/dia de manhã (ex.: 09:00 BRT)
por agendador externo — o arquivo `.github/workflows/bolao-sync.yml`
NÃO está no branch: a API retorna 403 para `.github/workflows/*`
(o GitHub App "Meta Muse AI" não tem permissão Workflows), então o
workflow precisa ser CRIADO MANUALMENTE pelo Marlon na interface web
do GitHub (Actions → New workflow, colando o conteúdo completo da
seção "Publicação manual do workflow" do corpo da PR da B2); sem ele, a
sincronização não roda sozinha (ver docs/DEPLOY.md).

Testes em `test/bolao-b2.test.ts` (15 testes: cliente — header,
erros, teto diário, header de rate-limit, sem chave
(`ApiFootballNotConfigured`); parsing — rodadas; check-coverage com
fake — ok (2 requisições) e sem liga; migration 013 2x (sem
`goals_scored`); sync com fake — preenchimento (jogos + resultado,
sem jogadores), idempotência, force, liga errada recusada, teto
esgotado; HTTP — 503/401/202/409/status e erro explícito sem chave).
Fixtures sintéticas em `test/fixtures/api-football-*.json` (nunca
usar como prova de cobertura real — a prova é o check-coverage ao
vivo). Os fixtures de eventos e escalações (`api-football-events-*`,
`api-football-lineups-*`) ficaram sem uso após a retirada do autor
do gol e serão removidos num follow-up (o fluxo de push desta PR
não apaga arquivos).

Pendências: B3 (telas + palpites) e B4 (apuração escrevendo scoring
+ history na mesma transação); confirmação de cobertura ao vivo
(rodar `npm run bolao:check-coverage` com a chave ligada e registrar
o resultado aqui e na PR); publicação manual do workflow
`.github/workflows/bolao-sync.yml` pelo Marlon; env
`API_FOOTBALL_KEY` no Render.

**Atualização B2.1 (2026-12-09): a D2 foi SUPERADA — ver seção B2.1
abaixo.** O plano gratuito da API-Football NÃO cobre a temporada
2027 (prova: rodada manual nº 1 do workflow diário, 2026-12-09
~22:59 -03 — 0 fixtures, erro "Free plans do not have access to
this season, try from 2022 to 2024"). A confirmação de cobertura via
check-coverage ficou sem objeto para 2027. O workflow diário já está
no repositório (PR #31, merge `2cd7dd4b`, 2026-12-09 ~22:57 -03) e
segue inalterado na B2.1.

## Bolão — etapa B2.1: jogos e resultados via FERJ (migration 014)

**D2 SUPERSEDED — D2.1: a fonte é a FERJ (decisão de Marlon,
2026-12-09 ~23:22 -03).** A API-Football (plano gratuito) não cobre
a temporada 2027 do Carioca: a rodada manual nº 1 do workflow
(2026-12-09 ~22:59 -03) acordou a API, recebeu 202, mas buscou 0
fixtures — erro "Free plans do not have access to this season, try
from 2022 to 2024". É restrição de plano, não dado ausente: esperar
até janeiro NÃO resolve. O plano pago (Pro, US$ 19/mês, 7.500
req/dia — preço por pesquisa pública em 2026-11-22, confirmar no
site do fornecedor antes de qualquer compra) não foi assinado e só
seria com ordem expressa de Marlon. Marlon escolheu investigar
outra fonte gratuita e apontou a FERJ; a investigação (relatório em
`hidden_files/ferj-investigacao-2026-12-09.md`, 2026-12-09 ~23:20
-03) concluiu **parcialmente viável** e Marlon autorizou construir
a integração (~23:22 -03).

**Fonte — Central de Jogos da FERJ, oficial e gratuita, sem chave
nem login:** `https://www.fferj.com.br/partidas` (domínio correto
com dois Fs; `ferj.com.br` não resolve). Página server-rendered
(HTML, sem API/JSON/RSS). O sorteio de 2027 (27/11/2026) deu 6
rodadas com janelas de datas (13/01, 17/01, 20/01, 24/01, 31/01,
06/02; final 07/03) mas SEM horários nem estádios exatos — a tabela
detalhada só sai no início de janeiro de 2027 (precedente de 2026).
Não há outra fonte oficial gratuita; a CBF não publica tabelas de
estaduais. `robots.txt` retorna 404 (sem proibição nem permissão
expressa); não foram encontrados termos de uso; a Sportradar é
parceira comercial de dados da FERJ.

**Cliente (`src/bolao/ferj.ts`):** visão do mês
(`?visao=mes&mes=<M>&ano=<AAAA>&genero=MASCULINO`; ids de
campeonato/série/categoria opcionais por env, ainda desconhecidos
para 2027). User-Agent identifica o projeto (`VascoNewsBot`).
Timeout de 20 s; SEM retries — 403/429 viram `FerjError` claro e a
rodada falha em vez de insistir. Contador de uso por data UTC em
memória. **Orçamento: 1 requisição/dia fora da temporada** (mês
corrente; nos dias 1–3 também o mês anterior, para não perder
resultados do fim do mês anterior — 2 requisições nesses dias);
**em temporada (jan–mar), +7 da visão por dia (backfill F7) — até
8/dia, 9 nos dias 1–3.**

**Parser (`parseFerjMatchesPage`, jsdom + linhas de texto visível):**
cabeçalhos de dia; hora colada ao status quando há status
(`"15:00ENCERRADO"`, sem espaço — agendado traz só a hora, sem
palavra); linha de competição (tem que conter "·"); mandante;
placar REAL `"Nx a M"` (`"1x a 0"`, `"2x a 2"`) — com sufixo de
pênaltis opcional (`"2x a 2PÊN. (4) x (5)"`, ignorado: vale o
placar do tempo normal); agendado traz `"xSem placar"` (ausência
de placar — a linha é consumida e NUNCA vira visitante; uma linha
com cara de placar no lugar do visitante rejeita o bloco);
visitante; estádio opcional (linha com cara de nome, em
MAIÚSCULAS ou título — `"Rei Pelé Rio de Janeiro"` também vale —
nunca link SÚMULA/OFÍCIO/BORDERÔ/VÍDEO). Os formatos antigos
(placar `"1 0"` numa linha ou `"1"` / `"0"` em duas) nunca ocorrem
na página real e seguem só como fallback. **Um número sozinho
("10") NÃO é placar** — o bloco é pulado em vez de adivinhado (e
nunca vira visitante).
**Guarda da competição (`isCariocaSerieA`):** exige ESTADUAL +
PROFISSIONAL, recusa B1/B2/base/feminino e exige "SÉRIE A" com
fronteira de palavra (a `"SÉRIE A2"` NÃO casa — o `includes`
antigo aceitava; corrigido na revisão da auditoria da PR #32, F3)
(ou rótulo terminado em " A"); env `BOLAO_FERJ_COMPETITION`
sobrescreve com um trecho exato. **O rótulo EXATO da Série A 2027
ainda não foi visto** — a FERJ só cadastra o campeonato em janeiro;
quando aparecer, confirmar e, se a heurística falhar, ajustar a
guarda ou o env (sem inventar rótulo antes de ver). Blocos
malformados são contados em `skipped_blocks`; outras competições,
em `ignored_other_competitions`.

**Chave estável (`ferj_key`):** a FERJ não expõe id público de
partida — a chave é `AAAA-MM-DD|mandante-canonico|visitante-canonico`,
onde o nome canônico é o nome normalizado (minúsculas, sem acento
nem pontuação) sem tokens de 1 letra e sem sufixos de clube
(`saf/fc/cr/ec/sc/se/aa/ac/futebol/clube/esporte/sociedade/esportiva/sport/sports/club`
— inclui as formas em inglês porque a página escreve "Boavista
Sport Club" e a semente "Boavista": sem isso, o mesmo jogo
duplicava). Ex.: `2027-01-13|vasco da gama|madureira`.

**Migration 014 (`db/migrations/014_bolao_ferj.sql`, idempotente):**
`kickoff_at` passa a aceitar NULL (jogo sem hora fica sem hora —
**NUNCA inventar horário**); novas colunas `kickoff_date DATE`
(data da rodada, mesmo sem hora), `ferj_key TEXT` + índice UNIQUE
`(edition_id, ferj_key)` e `venue TEXT`. As migrations 011–013 não
mudam. O cliente da API-Football (`src/bolao/api-football.ts`) e o
`check-coverage` ficam no código como diagnóstico (não apagados);
`API_FOOTBALL_KEY` continua no Render sem uso — o sync não a lê
mais.

**Semente — os 6 jogos do Vasco (só para a edição Campeonato
Carioca / 2027, nunca para edição de teste ou outro campeonato):**
Vasco x Madureira 13/01 (São Januário), Boavista x Vasco 17/01,
Vasco x Botafogo 20/01 (São Januário), Fluminense x Vasco 24/01
(Maracanã), Americano x Vasco 31/01, Vasco x Portuguesa 06/02 —
todos com `kickoff_at` NULL e `kickoff_date` da rodada. Estádios só
onde o sorteio declarou (São Januário rodadas 1 e 3, Maracanã rodada
4); os demais ficam NULL até a tabela detalhada.
**Consequência assumida: o travamento de palpites no apito fica
impreciso até janeiro** (sem hora, não há apito para travar) — a B3
precisa tratar jogo sem hora (ver pendências).

**Sincronização (`src/bolao/sync-ferj.ts`, idempotente):** resolve a
edição (nunca toca em `api_league_id`/`api_season`) → semente (só
Carioca 2027; não duplica nem regride data/hora que a FERJ já
corrigiu; re-toque sem mudança NÃO conta como upsert — F5) → busca mês corrente (+ anterior nos dias 1–3) → upsert
por `ferj_key` + reconciliação de data (mesmos times canônicos num
raio de ±2 dias corrigem a linha em vez de duplicar — a data da
rodada pode andar 1 dia na tabela detalhada) → hora preenchida
quando a FERJ publica (ISO em `-03:00`, sem horário de verão desde
2019; `COALESCE` nunca apaga hora já conhecida) → resultados dos
encerrados (`result_source='ferj'`; cancelado só sai de
'scheduled' — jogo encerrado com resultado não volta para
cancelado). Rodadas: janelas da Taça Guanabara (R1 13–14/01, R2
17–18/01, R3 20–21/01, R4 23–24/01, R5 30–31/01, R6 06–07/02);
jogo de grupo remarcado para até 3 dias depois da última janela
mantém a rodada 6 (F4 — antes virava mata-mata 7+); mata-mata sem janela vira 7, 8, 9… na ordem das datas; data longe
de tudo vira rodada desconhecida e o jogo é pulado com log (nunca
escrito sem rodada). **Layout mudou?** Se havia blocos com cara de
jogo e NENHUM foi extraído, a rodada falha com erro claro em vez de
fingir que o mês está vazio; em temporada (jan–mar), NENHUM bloco
detectado em nenhuma página (0 válidos, 0 ignorados, 0 pulados)
também falha — mês vazio de verdade (0 blocos) completa ok só fora
da temporada. **Limite do formato: a visão do mês só renderiza a
página 1 (~7 dias mais recentes — "Página 1 de 10" no snapshot de
nov/2026; o total informado, 197 partidas, NÃO está no HTML).** O
sync diário só precisa dos dias recentes, mas um intervalo sem
rodar maior que ~7 dias perde resultados — **F7 (limpeza pós-B2.1):
em temporada, a rodada busca também a visão por dia dos 7 dias
anteriores a hoje (a visão do mês já cobre hoje e os dias recentes;
mesma estrutura da do mês, mesmo parser; sem `tab`, URL
verificada ao vivo em 2026-12-10 na página do dia 10/12/2026),
deduplica mês+dia pela chave e cobre um gap de até ~7 dias; falha
num dia isolado não derruba a rodada (log `bolao_ferj_day_failed`
e segue com o que veio).**

**Endpoints (`src/server.ts`) — contrato INALTERADO para o workflow:**
`POST /bolao/admin/sync` (202/409, mesmo `INGEST_TOKEN`) e
`GET /bolao/admin/sync/status` (mesmo formato) agora rodam a FERJ.
O status ganha `ferj_usage_today` (`{ date, requests }`); o campo
`api_usage_today` continua existindo e lê 0. O resumo
(`BolaoSyncSummary`) ganha `source: 'api-football' | 'ferj'`
(`'ferj'` aqui), `league_id: null`, `requests_remaining: null` e os
opcionais `skipped_blocks` / `ignored_other_competitions`. CLI:
`npm run bolao:sync [-- --force]` (não precisa de chave) imprime o
resumo JSON. O workflow diário (`.github/workflows/bolao-sync.yml`,
cron 12:00 UTC = 09:00 BRT, secret `INGEST_TOKEN`, já no repo pela
PR #31) segue funcionando **sem alteração**.

**Testes em `test/bolao-ferj.test.ts` (26 testes: parser — mês
2027-01, dias reais 05/12 e 10/12/2026, placar em duas linhas,
"10" ambíguo, nomes/chave, guarda da competição, rodadas,
kickoffIso, regressão nos snapshots reais (s)/(t), "xSem placar"
e pênaltis (u); cliente — URL + User-Agent, 403, falha de rede,
mês inválido, visão por dia (x); migration 014 2x + UNIQUE; sync com fake — semente,
idempotência, página de janeiro, reconciliação de data, semente
só no Carioca 2027, página vazia, layout mudado, 0 blocos em
temporada (v), backfill por dia (w); HTTP — 503/401/202/409/status com resumo FERJ).**
O teste (o) de `test/bolao-b2.test.ts` foi retrabalhado para a FERJ
(fake FERJ de 3 jogos/1 resultado; sem chave, página vazia
completa ok com 0 jogos — fora da temporada). Fixtures sintéticas
em `test/fixtures/ferj-partidas-*.html`, com as linhas LITERAIS da
Central de Jogos (hora colada ao status, placar "Nx a M",
"xSem placar") — nunca usar como prova de cobertura real; a prova
ao vivo é a rodada diária do workflow após o deploy. **Regressão
contra a página REAL:** os snapshots da Central de Jogos baixados
em 2026-12-10 ~03:11 -03 estão copiados byte a byte em
`test/fixtures/ferj-real-*.html` e os testes (s)/(t) rodam o parser
sobre eles (mês 11/2026: 21 blocos renderizados detectados, 0
pulados — o parser antigo devolvia 0/0/0; os 197 informados pela
página são o total do mês, não o que o HTML renderiza). Bugs
encontrados pelos testes e corrigidos antes da PR: (1) "Boavista
Sport Club" ≠ "Boavista" na chave canônica duplicava o jogo — stop
tokens ` sport/sports/club` adicionados; (2) número isolado "10"
era lido como visitante — bloco agora é pulado; (3) `kickoff_date`
volta do pg como `Date` e todo jogo parecia "data corrigida" no
log — comparação normalizada para AAAA-MM-DD. **Correções da
auditoria da PR #32, rodada 1 (2026-12-10 ~03:30 -03):** (B1) o
`TIME_RE` exigia espaço antes do status, mas a página real traz
"15:00ENCERRADO" — espaço agora opcional; (B2) o placar real é
"Nx a M" com sufixo de pênaltis opcional e o agendado traz
"xSem placar" — ambos tratados, e linha com cara de placar nunca
vira visitante; (B3) as fixtures foram refeitas com as linhas
literais e os testes (s)/(t) rodam sobre os snapshots reais;
(F1) 0 blocos detectados em temporada (jan–mar) agora falha alto
em vez de completar ok; (F3) "SÉRIE A2" não casa mais na guarda;
(F2) estádio em título também é lido ("Rei Pelé Rio de Janeiro").

**Fragilidades conhecidas:** scraping de HTML — qualquer mudança de
layout quebra o parser (a guarda de layout falha alto, mas alguém
precisa olhar e corrigir); a visão do mês só renderiza a página 1
(~7 dias mais recentes) — o backfill por dia (F7) cobre um gap de
até ~7 dias em temporada; além disso, resultados ainda podem ser
perdidos; rótulo exato da Série A 2027 e ids de filtro
ainda não vistos (janeiro); horários/estádios exatos só com a
tabela detalhada (início de janeiro de 2027); `robots.txt` 404 —
nada proíbe expressamente, mas também nada autoriza; a FERJ pode
bloquear o acesso (403/429 → erro claro, sem retry).

**Limpeza pós-B2.1 (2026-12-10, PR a abrir):** follow-ups da
auditoria da PR #32, rodada 2 — **F4** (jogo de grupo remarcado
para até 3 dias depois da última janela mantém a rodada 6, e a
numeração do mata-mata não desloca), **F5** (re-toque da semente
sem mudança não conta como upsert), **F7** (backfill da visão por
dia dos últimos 7 dias em temporada; falha num dia isolado não
derruba a rodada) — os três implementados com testes (h)/(m)/(n)/
(w)/(x); **F6 (NÃO implementável agora): os ids de filtro de
janeiro (`BOLAO_FERJ_CAMPEONATO_ID`, `BOLAO_FERJ_SERIE_ID`,
`BOLAO_FERJ_CATEGORIA_ID`) ainda NÃO são descobríveis — a tabela
2027 da FERJ não foi publicada (o menu já lista "Carioca 2027",
mas sem ids na página até agora). NÃO inventar ids: quando a FERJ
cadastrar o campeonato (janeiro), descobrir os ids na própria
página (URL/parâmetros da Central de Jogos) e definir as envs no
Render; até lá, o cliente busca sem filtro de campeonato e o
rótulo da competição decide (ver `isCariocaSerieA`).** Fixtures
mortas da API-Football (`test/fixtures/api-football-events-*` e
`api-football-lineups-*`, sem referência em código) removidas; as
fixtures `api-football-fixtures-*` e `api-football-leagues-carioca`
ficam (o `check-coverage` ainda as usa como diagnóstico).

Pendências: B3 (telas + palpites — tratar jogo sem hora no
travamento) e B4 (apuração); confirmar o rótulo exato da Série A
2027 e os ids de filtro quando a FERJ cadastrar o campeonato
(janeiro) e registrar aqui; acompanhar a 1ª rodada real do workflow
após o deploy (`GET /bolao/admin/sync/status` — `last_run.source`
deve ser `'ferj'` e `ok` true); horários da tabela detalhada
(início de janeiro de 2027) chegam pelo próprio sync (preenchimento
de hora), sem código novo.

## Bolão — etapa B3 (back): palpites (sem migration nova)

**Escopo (autorização de Marlon, 2026-12-10 ~01:36 -03):** só o
backend de palpites — `POST /bolao/predictions` e
`GET /bolao/predictions` (ambos também sob `/api/`), em
`src/server.ts`. Telas de palpite são front (outro chat) e usam
estes endpoints. NADA de B4 (apuração) nesta etapa.

**Sem migration nova:** o schema da B0 já cobre tudo —
`bolao_predictions` com `UNIQUE (user_id, match_id)`, `home_score` /
`away_score` com CHECK `>= 0`, `locked_at` e `updated_at`; e o
`kickoff_at` já é anulável desde a migration 014 (B2.1). Não foi
criada migration 015.

**Palpite = só o placar** (`home_score` x `away_score`, inteiros
JSON `>= 0` nos dois lados; `0x0` vale; string, decimal, negativo
ou ausente → 400). **Sem autor do gol** (decisão de Marlon,
2026-12-09 ~21:41 -03): o corpo NÃO aceita `scorer_player_id` —
valor não-nulo → 400 (`null` explícito é aceito como ausência) — e
nada de artilheiro é lido nem gravado. `locked_at` continua NULL:
a trava é verificada na hora da escrita, não por flag; a B4 o
preencherá ao apurar.

**Upsert (1 palpite por usuário por jogo):** `INSERT ... ON
CONFLICT (user_id, match_id) DO UPDATE` — criar e alterar são o
mesmo endpoint, sempre 200, com `created: true/false` na resposta
(`(xmax = 0)` distingue inserido de atualizado). Alterar antes do
apito é permitido e esperado (o usuário pode corrigir o palpite);
depois do apito, nem criar nem alterar.

**Trava no apito inicial (D3) — 409:** jogo `finished` ou
`cancelled`, jogo com resultado registrado (placar não-nulo, mesmo
com status `scheduled` — cinto + suspensório) ou `kickoff_at` no
passado. A verificação é feita DENTRO do handler, antes de
qualquer escrita, com o `now` da requisição.

**DECISÃO — kickoff_at NULL (resolve a pendência da B2.1):** os 6
jogos da semente têm `kickoff_at` NULL (a FERJ só publica a hora
na tabela detalhada de janeiro de 2027). Enquanto a hora for NULL,
a trava por horário NÃO pode ser aplicada e o palpite fica ABERTO
— não se inventa hora nem se trava pela data da rodada
(`kickoff_date`). Quando o sync FERJ preencher `kickoff_at`, a
trava passa a valer automaticamente, sem código novo. Risco
assumido e registrado: até janeiro, um palpite pode entrar depois
do apito real de um jogo cuja hora ainda não foi publicada; a
mitigação é o próprio sync diário preencher a hora assim que a
FERJ publicar (e, na B4, só apurar palpites com `updated_at`
anterior ao `kickoff_at` quando ele existir — a decidir na B4).

**Pré-requisito — perfil completo (D1/D6):** sem linha em `users`,
o POST responde 409 pedindo o cadastro (nome, telefone e 18+) —
nunca se cria usuário implícito pelo palpite. Se o perfil for
apagado entre a checagem e o INSERT, o FK `user_id` (PG 23503)
vira o mesmo 409 (mesmo padrão da corrida 23505 da B1).

**Códigos:** 401 sem token/inválido, 503 sem `SUPABASE_URL` /
`SUPABASE_ANON_KEY` (via `requireBolaoAuth`, mesmo padrão da B1);
400 placar inválido, `match_id` malformado, scorer no corpo ou
filtro malformado; 404 jogo inexistente (UUID válido sem linha);
409 jogo travado ou perfil incompleto. O `match_id` de um jogo de
outra edição funciona normalmente (o jogo carrega a edição); o
`edition_id` do GET filtra pela edição do jogo, não do palpite.
Isolamento no caminho Fastify: TODA query filtra `user_id = sub`
(o pool conecta como `postgres` e bypassa o RLS — mesmo padrão da
B1); o GET nunca devolve palpite de terceiros.

**Resposta:** `{ prediction, created }` no POST;
`{ predictions: [...] }` no GET (limite padrão 100, máx. 100),
cada palpite com o jogo embutido (`match: { id, edition_id,
round, home_team, away_team, kickoff_at, kickoff_date, venue,
status, home_score, away_score }`) — `kickoff_date` só a data
(AAAA-MM-DD); `kickoff_at` ISO. NUNCA e-mail/telefone na resposta.

**Testes em `test/bolao-b3.test.ts` (14 testes (a)–(n): criação,
upsert, trava pós-kickoff, finalizado/cancelado/com resultado,
kickoff NULL aberto, placar inválido, jogo inexistente, sem token,
sem perfil, scorer → 400, GET só os meus + filtros, dois usuários
no mesmo jogo, 503, alias `/api/`).** Padrão de `bolao-b1.test.ts`
(verificador stubado via `setAuthVerifier`, migrations 001–014
aplicadas, `DATABASE_URL` exportado).

## Bolão — etapa B3 (back, parte 2): jogos + edições + alias de palpites (sem migration nova)

**Escopo (autorização de Marlon, 2026-12-10 ~01:36 -03; prompt da
auditoria, 2026-12-10 ~02:05 -03):** só o backend que faltava para
o front montar as telas de palpite — `GET /bolao/matches` e
`GET /bolao/editions` (ambos também sob `/api/`), em
`src/server.ts`, mais o alias `GET /bolao/me/predictions`. A PR #34
(palpites) já estava mergeada quando esta parte 2 foi construída
(main `ae71167`). As telas são front (outro chat) e usam estes
endpoints. NADA de B4 (apuração) nesta etapa.

**Sem migration nova:** o schema da B0 já cobre tudo —
`bolao_editions` (name/season/status/created_at) e `bolao_matches`
(placar, kickoff_at anulável desde a 014, kickoff_date, venue,
status). A edição vigente é DERIVADA do status, não é coluna.

**Edição vigente (is_current) — DECISÃO:** a `'open'` mais
recente, se houver; senão a `'draft'` mais recente; senão a mais
recente (mesmo `'closed'`). Determinístico (`created_at DESC, id
ASC`). Hoje só existe o Carioca 2027 (`'draft'`, criado pelo sync)
— ele é a vigente até que uma edição `'open'` apareça ou uma mais
recente seja criada. Nada nestes endpoints muda status: abrir ou
fechar edição é decisão de operação (B5/lançamento), não de
endpoint. `GET /bolao/editions` lista todas as edições
(`created_at DESC`) com `is_current`; `GET /bolao/matches` sem
`edition_id` usa a vigente, e com `edition_id` usa a pedida
(404 se inexistente; 400 se malformado; 404 se não há nenhuma
edição cadastrada).

**GET /bolao/matches — resposta:** `{ edition, matches: [...] }`,
cada jogo com `{ id, edition_id, round, home_team, away_team,
kickoff_at, kickoff_date, venue, status, home_score, away_score,
prediction }`. A ordem é `kickoff_at ASC NULLS LAST,
kickoff_date ASC NULLS LAST, round ASC, id ASC` (jogo sem hora vai
por último). O `prediction` é o palpite DO PRÓPRIO usuário
(`{ id, home_score, away_score, locked_at, created_at, updated_at
}`) ou `null` — o `LEFT JOIN` filtra `user_id = sub`, o mesmo
isolamento do `GET /bolao/predictions` (B3); o palpite de terceiros
NUNCA aparece. Limite padrão 100, máx. 100.

**Alias canônico — DECISÃO:** o front espera
`GET /bolao/me/predictions` (mesma família de `/bolao/me` e
`/bolao/me/history`, que ele já usa). O alias foi adicionado como
rota do MESMO handler de `GET /bolao/predictions` — as duas rotas
devolvem o mesmo corpo — e `/bolao/me/predictions` passa a ser o
nome CANÔNICO, comunicado ao front no corpo da PR.
`/bolao/predictions` continua funcionando e NÃO será removido
(compatibilidade). Ambas também existem sob `/api/`.

**Sem inventar hora:** `kickoff_at` NULL continua NULL na
resposta; `kickoff_date` é só a data da rodada (AAAA-MM-DD). Este
endpoint só LISTA — nada é travado pela data.

**Códigos:** 401 sem token/inválido, 503 sem `SUPABASE_URL` /
`SUPABASE_ANON_KEY` (via `requireBolaoAuth`, mesmo padrão da
B1/B3); 400 `edition_id` malformado; 404 edição inexistente ou
nenhuma edição cadastrada. NUNCA e-mail/telefone na resposta.

**Testes em `test/bolao-b3-parte2.test.ts` (9 testes (a)–(i):
edições com vigente marcada, matches na vigente, matches por
edição, só o meu palpite, placar + kickoff NULL, 401, 400/404,
alias canônico + aliases `/api/`, fallback da vigente para a
draft mais recente — o (i) é o ÚLTIMO do arquivo porque apaga a
edição 'open').** Determinismo sob execução paralela: nenhum
outro arquivo de teste cria edição `'open'` (verificado por grep —
todos usam `'draft'`), e as edições daqui têm `created_at`
explícito em 2098 (mais recente que as edições "agora" dos outros
arquivos).

## Bolão — etapa B4: apuração automática (sem migration nova)

Apuração dos palpites a partir do resultado registrado, em
`src/bolao/score.ts` (função) + `src/bolao/score-cli.ts` (CLI
`bolao:score`, por jogo `--match <uuid>` e por edição
`--edition <uuid>`). Sem migration nova: o schema da B0 já cobre
`bolao_scoring` (prediction_id UNIQUE, CHECK de total),
`bolao_points_history` (UNIQUE (prediction_id, adjustment_seq)
desde a migration 015 — antes, prediction_id UNIQUE —,
append-only) e `locked_at` em `bolao_predictions`.

**Regras de pontuação (D3, sem artilheiro):** placar exato 10
(`points_score`); vencedor certo com placar errado 3
(`points_winner`) — o empate certo conta como vencedor certo;
resto 0. `points_scorer` é SEMPRE 0 (não há bônus de artilheiro,
retirado por decisão de Marlon, 2026-12-09 ~21:41 -03) e
`points_total` é a soma (CHECK do schema). Nada de autor do gol
em código, docs ou testes.

**O que a apuração escreve (uma transação por jogo):** uma linha
em `bolao_scoring` e uma em `bolao_points_history` por palpite
apurado, com `scored_at`, e `locked_at` do palpite. O `locked_at`
é o kickoff quando conhecido; sem hora conhecida, o instante da
apuração — nunca se inventa hora. A B3 deixou `locked_at` NULL e
documentou que a B4 o preencheria ao apurar; é o que acontece
aqui, para todos os palpites do jogo (apurados, já apurados e
tardios).

**Idempotência:** re-apurar o mesmo jogo NÃO duplica pontos nem
histórico — o palpite já apurado é detectado pela linha existente
em `bolao_scoring` (`ON CONFLICT DO NOTHING`) e contado como
`already_scored`. O resultado é tratado como final depois de
apurado: uma correção de resultado NÃO re-apura sozinha — a
correção é feita com `--force` (ver a seção de follow-up da B4
logo abaixo).

**Filtro de pontualidade:** só é apurado o palpite com
`updated_at` ANTERIOR ao `kickoff_at`. Um palpite editado depois
do apito fica fora da apuração (`skipped_late`, sem linha de
apuração nem de histórico) — a B3 já bloqueia edição pós-apito
quando o kickoff é conhecido, então o tardio só existe se o
kickoff_at foi preenchido depois da edição (ou por escrita
direta no banco).

**DECISÃO (kickoff_at NULL):** quando o kickoff_at ainda é NULL
no momento da apuração, o filtro por horário NÃO se aplica — o
palpite é apurado normalmente e o resumo marca `kickoff_null:
true`. Não se inventa hora. O risco residual é um palpite criado
depois do apito real mas antes do sync marcar o jogo como
`finished` (a B3 só bloqueia criação em jogo finished) — janela
de horas, mitigada pelo sync diário, que preenche o kickoff_at
em janeiro, antes do campeonato. Na prática o kickoff_at já
estará preenchido quando o jogo for apurado: a FERJ publica a
tabela detalhada em janeiro/2027 e o sync a preenche (B2.1).

**Gatilho — DECISÃO:** esta etapa NÃO liga a apuração automática
dentro do sync. A apuração é função + CLI. O gatilho — CLI manual,
endpoint admin ou automático após o sync — é decisão de
operação/B5. O ranking (`GET /bolao/ranking`) lê `bolao_scoring`
e pode ficar até 60 s desatualizado por causa do cache (mesmo TTL
das demais listas públicas).

**Só apura jogo finalizado COM placar:** jogo agendado,
cancelado ou finalizado sem placar devolve `ok: false` sem
escrever nada. A apuração por edição só olha jogos `finished`
(agendados/cancelados nem entram em `matches_total`).

**Testes em `test/bolao-b4.test.ts` (11 testes (0)–(j), dados
sintéticos — nenhum jogo do Carioca foi disputado ainda; estreia
13/01/2027; a validação real só vem após o 1º jogo): exato 10,
vencedor 3, erro 0, empate exato/vencedor/errado, re-apuração sem
duplicar, tardio fora + pontual apurado, kickoff NULL apurado,
jogo sem resultado, edição idempotente, CLI `--match` (ok e
inexistente).** O seed do teste usa retry de deadlock (40P01)
nos inserts — sob execução paralela da suite completa outro
arquivo pode travar as mesmas páginas de índice; o mesmo flake
de paralelismo já documentado nas auditorias das PRs #32–#35
(produção não precisa disso: o CLI apura um jogo por vez,
sequencialmente).

## Bolão — B4 follow-up: correção de resultado (--force)

**Motivo (achado nº 1 da revisão de terceira via da PR #36):**
corrigir um resultado é ação ROTINEIRA de operador — o sync com
`--force` sobrescreve o placar de um jogo finalizado —, mas a
apuração não tinha como corrigir os pontos: re-apurar devolvia
`already_scored` e os pontos antigos ficavam. Prova do auditor:
jogo apurado 2x1 (16 pts), placar corrigido para 0x3, re-apuração
sem força mantinha os 16 pts, quando o correto seria 3. Sem um
caminho de correção, bastava um operador rodar o sync com
`--force` após correção da FERJ para o ranking ficar errado, sem
erro visível.

**O caminho de correção (`--force`):** `scoreBolaoMatch` e
`scoreBolaoEdition` aceitam `options.force` e o CLI `bolao:score`
aceita a flag `--force` (com `--match` ou `--edition`). Com
`--force`, a apuração RECALCULA os pontos a partir do resultado
ATUAL do jogo: atualiza a linha de `bolao_scoring` e registra o
ajuste em `bolao_points_history` como lançamento NOVO. Sem
`--force`, o comportamento não muda (palpite já apurado conta
como `already_scored`).

**Semântica exata do --force:**
- Só recalcula a partir do resultado ATUAL registrado no jogo;
  o jogo continua precisando estar `finished` COM placar.
- Palpite cuja pontuação não mudou conta como `already_scored`
  (nada a corrigir, nenhum lançamento novo no histórico).
- Palpite corrigido conta como `predictions_corrected`; o resumo
  traz `forced: true` e `points_adjusted` (soma dos deltas, pode
  ser negativa) — `points_awarded` continua sendo só os pontos de
  palpites apurados do zero nesta rodada.
- O filtro de pontualidade continua valendo na re-apuração:
  palpite com `updated_at` posterior ao `kickoff_at` fica fora
  (`skipped_late`) e não tem os pontos corrigidos. Com
  `kickoff_at` NULL, o filtro não se aplica (mesma decisão da B4).
- A linha de `bolao_scoring` é lida com `FOR UPDATE` no caminho
  com força, para serializar duas correções simultâneas do mesmo
  palpite (a segunda relê os pontos já corrigidos e cai em
  `already_scored`).

**Histórico append-only (migration 015):** o ajuste é um
lançamento NOVO em `bolao_points_history`, com os pontos NOVOS
(totais, nunca negativos — os CHECKs de pontos continuam
valendo); o lançamento original nunca é reescrito. A migration
`015_bolao_history_ajustes.sql` foi NECESSÁRIA para isso: a B1
criou `bolao_points_history` com `prediction_id UNIQUE` (um
lançamento por palpite), o que impedia qualquer lançamento de
ajuste. A 015 adiciona `adjustment_seq INT NOT NULL DEFAULT 0` e
troca a UNIQUE para `(prediction_id, adjustment_seq)` — o
lançamento original tem seq 0; cada correção soma um lançamento
com seq crescente. Nenhum dado existente muda (os lançamentos
atuais ganham seq 0). O lançamento mais recente por palpite é o
vigente. O ranking lê `bolao_scoring` (uma linha por palpite,
atualizada na correção), então não há dupla contagem. O endpoint
`GET /bolao/me/history` lista os lançamentos por `scored_at`
decrescente — o ajuste aparece antes do original. A migration é
idempotente (ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT sob IF
EXISTS, CREATE UNIQUE INDEX IF NOT EXISTS).
**Desvio de escopo registrado:** a tarefa pedia mexer só em
`src/`, `test/` e `docs/`, mas sem a migration 015 o `--force`
teria que reescrever o histórico (quebrando o append-only) ou
deixá-lo desatualizado (scoring corrigido, histórico com os
pontos antigos). A 015 é a menor mudança de schema que preserva
o append-only.

**Limpeza de docs nesta PR:** (a) o cabeçalho da migration 011
ainda descrevia "exato 10, vencedor 3, goleador 5 (máx. 15)" e
desempate com artilheiros — corrigido para as regras atuais (sem
artilheiro, máx. 10 por jogo, desempate exatos → vencedores →
sorteio público), e o COMMENT de `bolao_scoring` ("goleador certo
(5)") corrigido para "sempre 0". Só comentários: NENHUMA
instrução SQL da 011 mudou. (b) O cabeçalho do CLI dizia saída 0
"quando a apuração roda", mas `--match` em jogo sem resultado
sai exit 1 — a doc foi alinhada com o comportamento real
(exit 0 quando apura; exit 1 em erro de argumento,
jogo/edição inexistente, jogo sem resultado ou falha de banco).

**Testes em `test/bolao-b4-followup.test.ts` (6 testes (a)–(f),
dados sintéticos):** o caso do auditor 16 → 3 com e sem --force
(original intacto + 4 lançamentos de ajuste); --force sem
mudanças (already_scored, sem lançamento novo); pontualidade na
re-apuração (tardio fora, pontual corrigido); kickoff NULL +
--force; CLI `--match --force`, `--match` sem --force e
`--edition --force`; jogo sem resultado + --force (ok: false).

**Pendentes para a B5 (achados nº 2, 3 e 4 da revisão de
terceira via da PR #36 — NÃO incluídos nesta PR):** (2) pontos
órfãos no ranking se um jogo deixar de ser `finished` (o ranking
não filtra status — só alcançável por manipulação direta no
banco, pois o sync nunca reverte `finished`); (3) usuário com
palpites só tardios é invisível no ranking (nem com 0) e o
histórico volta vazio; (4) corrida B3↔B4 (palpite editado no meio
da apuração pode pontuar com o placar antigo — janela de
milissegundos, sem FOR UPDATE na leitura da B3 nem revalidação
antes do COMMIT).

## Bolão — B5: operação (gatilho, abertura/fechamento, achados nº 2, 3, 4 e 7)

**Motivo:** a apuração existe (B4) e a correção existe
(follow-up #37), mas nada disso era automático nem operado: a
apuração só rodava por CLI manual, a edição nascia `draft` e
nunca mudava de status, e quatro achados da revisão de terceira
via da PR #36 estavam pendentes. A B5 liga a operação: o sync
apura sozinho, a edição tem ciclo de vida operado por endpoints
de admin, e os achados são fechados. Sem migration nova. Nada
em `app/`, nada em `.github/workflows/`.

### 1. Gatilho da apuração no fim do sync (decisão central)

Quando o sync da FERJ registra resultado de jogo finalizado,
esse jogo é apurado automaticamente no fim do mesmo sync
(`src/bolao/sync-ferj.ts`, fase 6), via `scoreBolaoMatch`. Só
apura jogo finalizado COM placar; jogo sem resultado não apura
(nada inventado). Re-apuração é idempotente: jogo já apurado
volta como `already_scored`, sem duplicar pontos nem histórico.

Se o sync rodar com `--force` e re-registrar o placar de um
jogo já apurado, a re-apuração roda automaticamente COM
`--force`: os pontos são corrigidos e o ajuste fica no
histórico (mesma semântica do follow-up #37). Jogo finalizado
que já estava registrado antes desta rodada (sem re-registro)
também entra como candidato com `forceScore: false` — assim,
uma edição aberta depois do resultado é apurada no sync
seguinte sem ação manual.

**Falha de apuração não derruba o sync:** se a apuração de um
jogo falhar, o erro é logado (`bolao_sync_score_failed`) e o
jogo conta em `matches_failed`; o sync continua ok. O resumo
do sync ganha o bloco opcional `scoring`
(`BolaoSyncScoringSummary` em `src/bolao/sync.ts`):
`matches_total`, `matches_scored`,
`matches_already_scored`, `matches_corrected`,
`matches_skipped`, `matches_failed`, `points_awarded`,
`points_adjusted` e `skipped_reason` (só preenchido quando
houve ao menos um jogo pulado).

**Limitação documentada:** só são apurados os jogos
finalizados presentes no lote buscado (visão do mês + backfill
de 7 dias). Um jogo finalizado fora desse lote não é apurado
nesta rodada — o CLI `bolao:score --edition` cobre esse caso
(apuração manual por edição).

**Edição `draft` não apura no gatilho:** jogos de edição em
preparação são pulados (`matches_skipped`, motivo cita
`draft`); no sync seguinte à abertura, são apurados sem ação
manual.

### 2. Abertura e fechamento de edições

Novo `src/bolao/editions.ts` (`openBolaoEdition` /
`closeBolaoEdition`) e endpoints de admin em `src/server.ts`
(mesma autenticação `INGEST_TOKEN` do sync):
`POST /bolao/admin/editions/:id/open` e
`POST /bolao/admin/editions/:id/close` (também sob `/api/`).

Cadeia estrita: `draft → open` e `open → closed`, só. Recusas
(409): fechar `draft` ("abra antes de fechar"), abrir
`closed` (não há reabertura), abrir/fechar edição já nesse
status, e abrir enquanto outra edição está `open` (só uma
edição `open` por vez — `is_current` ficaria ambíguo).
Códigos: 400 id malformado, 404 inexistente, 409 transição
inválida. As transições são serializadas com
`LOCK TABLE bolao_editions IN SHARE ROW EXCLUSIVE MODE`
dentro da transação (ação de operador, rara, milissegundos;
sem advisory lock de sessão — inseguro no pooler em modo
transação, conforme o comentário do lock de ingestão em
`src/server.ts`).

**Edição fechada não aceita palpite novo:** `POST
/bolao/predictions` em edição `closed` devolve 409 ("edicao
encerrada"). **Edição `draft` ACEITA palpite** (decisão B5):
o Carioca 2027 nasce `draft` no sync e os palpites são
coletados antes da abertura; a abertura é o marcador
operacional de que a edição vale pontos. O fechamento não
apaga nada: palpites, apuração e histórico permanecem; o
ranking continua consultável; a apuração manual por CLI segue
funcionando em edição fechada.

**Apuração só em edição `open`/`closed` — o portão fica nos
pontos de entrada, NÃO dentro de `scoreBolaoMatch` (decisão
deliberada):** o gatilho do sync pula edições `draft` e o CLI
recusa edição `draft` (exit 1, `{ok: false, reason: 'edicao em
preparacao (draft)...'}`). Motivo: impor o portão dentro de
`scoreBolaoMatch` obrigaria os seeds dos testes da B4 e do
follow-up a usar edições `open`, e uma edição `open` viva de
outro arquivo de teste rodando em paralelo quebra o teste (i)
da B3 parte 2 ("sem edição open, a vigente é a draft mais
recente" — `is_current` é global). Provado por reprodução:
B3 parte 2 + follow-up juntos falhavam (i)
deterministicamente com seed `open`; com os seeds de volta a
`draft` e o portão nos pontos de entrada, a suite passa.

### 3. Achados da terceira via fechados nesta PR

**Nº 2 — pontos órfãos: DECISÃO — filtrar o ranking por jogo
finalizado.** `GET /bolao/ranking` faz LEFT JOIN de
`bolao_scoring` com o filtro `m.status = 'finished' AND
scores NOT NULL` na condição do JOIN (não no WHERE): o
usuário cujos pontos somem continua aparecendo, com 0, em vez
de desaparecer. Só é alcançável por manipulação direta no
banco (o sync nunca reverte `finished`); é reversível — se o
jogo voltar a `finished`, os pontos voltam sem re-apuração.
`GET /bolao/me/history` NÃO filtra: é a trilha de auditoria
(inclui os ajustes de correção).

**Nº 3 — usuário só com palpites tardios: DECISÃO — aparece
no ranking com 0.** A base do ranking mudou de
`bolao_scoring` para `bolao_predictions` (todos os
participantes da edição) com LEFT JOIN para a apuração;
`scored_predictions` conta as linhas de apuração e os pontos
são COALESCE para 0. Quem participou aparece; quem não
pontuou aparece com 0.

**Nº 4 — corrida B3↔B4: travada com lock na linha do jogo.**
`POST /bolao/predictions` agora roda numa transação curta:
leitura do jogo com `FOR UPDATE` → checagem do lock (inclui
edição fechada) → checagem do perfil → upsert → COMMIT.
`scoreBolaoMatch` lê o jogo com o mesmo `FOR UPDATE` dentro
da sua transação, então os dois caminhos se serializam por
jogo: ou o palpite entra primeiro e é apurado com o valor
novo, ou a apuração entra primeiro e o palpite é recusado
(jogo `finished`). Transações curtas (milissegundos) — não a
transação longa ociosa descartada no comentário do lock de
ingestão.

**Nº 7 — leitura do jogo fora da transação: corrigido.**
`scoreBolaoMatch` agora lê o jogo DENTRO da transação
(`BEGIN` → `SELECT ... FOR UPDATE` → validação → apuração →
`COMMIT`); retornos antecipados fazem ROLLBACK; o ROLLBACK do
catch é defensivo (`.catch(() => undefined)`) para não
mascarar o erro original. Nenhuma regra de pontuação mudou.

### 4. Regulamento

`docs/REGULAMENTO.md` documenta as regras que já valem no
código (pontuação, desempate, palpite tardio, correção com
`--force`, sorteio, prêmios, cadastro, idade mínima, gratuidade
e caráter promocional). Uma pendência operacional permanece
aberta e está declarada no regulamento sem inventar nada:
**o procedimento do sorteio público** (data, formato e
registro do resultado) ainda será definido antes do anúncio
do pódio.

**Testes em `test/bolao-b5.test.ts` (10 testes (a)–(j), dados
sintéticos + cliente FERJ falso):** (a) gatilho apura jogo
finalizado automaticamente, 2ª rodada sem duplicação; (b)
correção automática após sync `--force` (A 2x1 10→0, B 1x2
0→3, `points_adjusted` -7, histórico com 4 lançamentos: 2
originais + 2 ajustes seq 1); (c) `draft` pula a apuração e
apura na rodada após a abertura; (d) transições com recusas;
(e) endpoints HTTP de admin (401/400/404/409) + fechada
bloqueia palpite, `draft`/`open` aceitam; (f) ranking sem
pontos órfãos (jogo fora de `finished` → [0,0]; voltando →
[3,0]); (g) usuário só com palpite tardio aparece com 0; (h)
corrida: POST HTTP bloqueado pelo lock do jogo, depois 409
após o `finished` commitar, palpite inalterado; (i) 5
chamadas simultâneas de `scoreBolaoMatch` — uma apura,
quatro `already_scored`, sem erros nem duplicatas; (j) CLI
recusa `draft` (exit 1) e apura depois da abertura.
Ajustes em testes existentes: B4 (j) e follow-up (e) abrem a
edição (com retry em "outra edicao ja esta aberta") antes do
CLI e fecham depois; B1 (h) marca os 4 jogos como `finished`
2x1 antes de inserir as linhas de apuração (filtro nº 2); B3
parte 2 (i) ganhou espera por polling (até 30s) por nenhuma
edição `open` antes de afirmar (estado global, sensível a
arquivos paralelos).

**Evidência de testes (2026-12-10):** build 0 erros; B5
dirigidos 10/10; 7 arquivos do bolão juntos 90/90; suite
completa com `DATABASE_URL` exportado: 427 passou / 0 falhou
/ 5 pulados (rodadas 2 e 6; só o `ai-cache` pré-existente
falha em nível de arquivo — guarda "banco sem artigos").
Outras rodadas mostraram flakiness paralela pré-existente
(rodada 1: B5 (g) falhou 1x; rodada 3: colapso sistêmico com
9 arquivos falhando, incluindo arquivos não tocados, e 62
pulados; rodada 5: B5 (f)/(g)/(h)) — nenhum dos casos se
reproduziu isolado, no subconjunto do bolão ou nas rodadas
limpas; registrado honestamente no corpo da PR.

**Pendentes após a B5:** F6 (horários exatos e IDs de filtro
2027 da FERJ, para janeiro); procedimento do sorteio público
(data/formato/registro); passos manuais B1 de Marlon
(Supabase URL Configuration; Render `SUPABASE_URL` /
`SUPABASE_ANON_KEY`); follow-ups baixos da B1; remoção futura
do campo legado `points_scorer` de `GET /bolao/me/history`.

## Follow-up pós-#26: duplicado na ingestão + artigos sem texto e clusters (2026-12-10)

**1. Artigo duplicado na ingestão — causa-raiz e correção.**
O mesmo post do Vasco Notícias foi ingerido duas vezes como dois
registros distintos: `39e6ac32` como
`/noticias/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/`
e `4c64513f` como
`/exclusivas/vasco-avanca-por-kaio-cesar-e-discute-emprestimo-com-o-al-hilal/`,
mesmo título, mesma fonte e mesmo `published_at`
(2026-12-09T12:26:19Z). O mesmo par se repetiu em "Torcida do Vasco
escolhe favorito para assumir a camisa 10 em 2027" (`3a3ac485`
`/noticias/`, `0b03a733` `/exclusivas/`, 2026-12-09T11:19:08Z).
Causa-raiz, verificada no feed da fonte e na API de produção: o
permalink do Vasco Notícias é `/%categoria%/%slug%/` e a categoria
primária do post muda — o feed lista o mesmo post com a URL nova
quando a categoria muda (o feed atual mistura links `/noticias/` e
`/exclusivas/` entre posts diferentes, e o post Kaio César hoje está
só como `/noticias/`). A URL canônica (`canonicalUrl`, dedup.ts) não
colapsa o segmento de categoria (e nem deve: em geral, o caminho faz
parte da URL), então o `url_hash` difere e o `ON CONFLICT (url_hash)`
não dispara. Não foi corrida: corrida com a mesma URL seria barrada
pela `UNIQUE(url)`; as URLs eram diferentes. O caminho real também
não tinha nenhuma guarda por título (só o dry-run checava
`isDuplicateTitle`).
Correção (`src/ingest/run.ts`, `storeArticle`): guarda exata antes
do INSERT — mesma fonte + mesmo `title_norm` + mesmo `published_at`
=> `dup_title`, sem inserir. O contador `duplicatesTitle` passa a
ser incrementado no caminho real (`ingestSource`), não só no
dry-run. Decisões: a similaridade de título (0,85) continua só no
dry-run, de propósito — dois artigos distintos com títulos quase
idênticos não podem ser descartados no caminho real; `published_at`
NULL pula a guarda (fica só o `url_hash`); corrida residual entre
duas rodadas paralelas não tem árbitro (sem índice UNIQUE para a
tríplice) — em produção as rodadas são serializadas pelo lease de
ingestão e, dentro de uma rodada, os itens do mesmo feed são
processados em sequência. Testes em
`test/ingest-dedup-variante-url.test.ts` (6 testes (a)–(f)): o caso
real, tempo diferente insere, fonte diferente insere, NULL pula a
guarda, título com acento/caixa diferente cai na guarda, e o
`ingestSource` conta `duplicatesTitle 1`.
Pendente (decisão do Marlon, sem tocar em produção aqui): os
duplicados já gravados (`39e6ac32`/`4c64513f` e `3a3ac485`/`0b03a733`)
continuam no banco e aparecem como duas entradas do mesmo cluster
até que alguém os remova — a remoção é dado de produção e não foi
feita nesta PR.

**2. Artigos sem texto chegam a virar clusters no Feed? — investigação.**
Resposta: sim, normalmente — `full_text` não tem nenhum papel na
clusterização nem na visibilidade do feed. Evidência de código:
`sameFact` (`src/intelligence/cluster.ts`) usa só título,
`publishedAt` e nomes próprios; `listFeed` (`src/server.ts`)
filtra só por `max_relevance >= feed_cutoff` (50) e `NOT
needs_review` (+ não-retirado) — não há nenhuma condição sobre
`full_text` em nenhuma query do feed; `storeArticle` cria cluster
(singleton ou vínculo) para todo artigo inserido, sem condição de
texto. A causalidade é inversa: a coleta de texto completo
(`fetchFullTextForVisible`) só processa artigos JÁ visíveis (score
>= 50), ao fim da rodada, 50 por rodada — a ausência de `full_text`
é consequência da invisibilidade, não causa. O caso observado
confirma: o artigo "Douglas Ruas estuda rever concessão do Maracanã
e mudar gestão do estádio" (`955d83f2`, Vasco Notícias,
2026-12-10T11:21:06Z) está no banco sem `full_text` e fora do
`/feed` porque o score pelas regras é **15** (só o sinal de fonte
dedicada; o título não tem "vasco", pessoa, apelido ou estádio, e
o "Vasco Notícias" do trecho é boilerplate "O post ... apareceu
primeiro em" removido antes da pontuação por `cleanForScoring`) —
15 < 50, abaixo do corte; nem `needs_review` (30–49) ele é. Score
reproduzido com o `scoreRelevance` real e a config real. Condição
para um artigo sem texto aparecer no feed: score >= 50 (e não
`needs_review`) — por exemplo, um artigo visível cuja coleta de
texto falhou (robots/paywall/timeout) ou que ainda não entrou no
lote de 50 da rodada aparece no feed só com trecho + link. Nas
páginas 1 e 2 do `/feed` conferidas em 2026-12-10 (~09:00 -03),
todos os representantes tinham `full_text` — esperado, porque o
coletor cobre os visíveis a cada rodada. Nenhuma mudança de
comportamento neste item, só a investigação.

## Vídeo do X na notícia: referência ao post + embed oficial (2026-12-11, migration 016)

Questão de Marlon (2026-12-11 ~05:02 -03): quando a notícia do X é
reportada no portal, não vem com o vídeo. Reproduzido em produção
no mesmo dia: artigo `e5d965ac` ("Vencedora do 'Revela Vasco',
Maria Fernanda Gondim manda recado para a torcida; assista",
Netvasco n/398156, Fonte: X oficial do Vasco) — o post original
tem vídeo (`x.com/VascodaGama/status/2131176432147783788/video/1`),
mas a API devolvia `image_url: null`, nenhum campo de vídeo/embed,
e o `full_text` só com o resíduo quebrado do embed
(`.../video/1">pic.twitter.com/6Yl4r1hZpP`).

Causa-raiz (três pontos, nenhum deles o front): (1) o corpo do
item RSS do Netvasco traz o embed oficial do X
(`blockquote.twitter-tweet` com os links do status), mas
`normalizeRssItem` (`src/ingest/rss.ts`) só extraía título, trecho
(`stripHtml`), imagem (`<img>`) e autor; (2) o modelo não tinha
campo de mídia/embed de artigo — `articles` só tinha `image_url` +
`full_text`; (3) a coleta de texto completo
(`src/ingest/fulltext.ts`) extrai só texto via Readability: o
player some e sobra o resíduo.

Correção (backend; exibição é do front, outro chat): guardar só a
**referência ao post original** — `articles.x_post_url` +
`x_has_video` (migration 016) — extraída do corpo do item RSS na
ingestão (`src/ingest/x-post.ts`, via `applyFonteFilter`, só quando
a fonte primária é "x"; GE/Lance/UOL/Gazeta não extraem, mesmo
citando link do X). **Nunca baixamos nem hospedamos o vídeo**
(regra do projeto): o front exibe pelo **embed oficial do X**
(`blockquote.twitter-tweet` + `widgets.js`; o player é do X,
servido pelo X). Contrato na API: `x_post: { url, has_video }` no
artigo público (`toPublicArticle` — vale para `/articles`,
`/articles/:id`, representante do `/feed` e do `/clusters/:id`) e
nos membros de cluster do `/feed` e do `/clusters/:id`; sem
referência, a chave nem aparece. Detecção de vídeo: link
`/status/<id>/video/<n>` no corpo (foto é `/photo/<n>`; só texto,
apenas o link do status). Dois posts no corpo: o com vídeo vence;
sem vídeo, vale o último status (regra do último "Fonte:").
Backfill na própria migration a partir do `articles.raw` já
gravado (sem refetch, idempotente, só `primary_source = 'x'` e
`x_post_url IS NULL`): artigos X antigos ganham a referência no
deploy. O resíduo do embed também é removido do `full_text` na
extração (`extractArticleText`).

Pendente (front, outro chat): renderizar o embed oficial quando
`x_post` vier na resposta — em especial `has_video: true`, que é
o caso do "assista" sem vídeo. Sem isso, o backend entrega a
referência e o portal continua sem mostrar o player.

## Notificações Web Push — backend (2026-12-11, migration 017)

Autorização de Marlon (2026-12-11 ~10:04 -03), com a prioridade dele:
"Mercado da bola é a notificação prioritária, informações pré jogos
também". Esta etapa é só o backend; o botão de ativar e o service
worker são a etapa seguinte, no front, a partir do contrato abaixo.

**Mapeamento de categorias** (slugs reais de `config/categories.json`):
mercado da bola = categoria principal `mercado-da-bola` (prioridade
1). **Não existe categoria "pré-jogo"** — a regra adotada é categoria
principal `jogo` + sinal de pré-jogo no título/trecho (escalação,
provável, desfalque, relacionados, arbitragem, ingressos, onde
assistir, concentração, treino fechado/último treino; lista em
`PRE_MATCH_SIGNALS`, `src/push.ts`). Pós-jogo (placar, vitória,
derrota) não notifica: o pedido foi informação ANTES do jogo.
Categoria secundária não conta — só a principal
(`article_scores.primary_category`), para não virar spam.

**Quando dispara:** ao fim da rodada de ingestão, depois da
classificação (só então categoria principal e relevância existem; na
ingestão o artigo nasce com a categoria default da fonte). Só artigo
visível no feed notifica (relevância >= `feed_cutoff`, sem
`needs_review`, sem retirada ativa), coletado há no máximo 2h e
publicado há no máximo 24h — sem a janela, o primeiro deploy
notificaria o estoque antigo de uma vez.

**Dedup e teto:** um aviso por cluster (`push_notifications`,
reivindicado antes do envio) — a mesma notícia de fontes diferentes
não vira dois avisos. Teto por aparelho: no máximo 3 avisos por hora
(`PUSH_MAX_PER_HOUR`) e no máximo 3 clusters por rodada
(`PUSH_MAX_PER_RUN`); a coleta roda a cada 10 min e spam faz a pessoa
desativar. Sem assinantes, o cluster não é reivindicado (o aviso não
é queimado). Assinatura morta (404/410 do push service) é removida
no disparo.

**VAPID por ambiente:** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
`VAPID_SUBJECT` (ver `.env.example` e `docs/DEPLOY.md`). A privada
nunca é commitada, logada ou exibida; a pública sai por
`GET /push/vapid-public-key`. Sem as envs, o disparo fica desligado
de forma graciosa (log `push_disabled`) e os endpoints de assinatura
respondem 503 — ingestão e servidor não quebram.

**Contrato para o front:**
- `GET /push/vapid-public-key` (alias `/api/...`) → `{ public_key }`
  ou 503 sem VAPID.
- `POST /push/subscriptions` com o `PushSubscriptionJSON` do
  navegador (`{ endpoint, expirationTime, keys: { p256dh, auth } }`,
  `user_agent` opcional) → 201 criado / 200 atualizado; 400 se
  inválido; 503 sem VAPID.
- `DELETE /push/subscriptions` com `{ endpoint }` → `{ ok, removed }`.
- Payload da notificação: `{ title, body, icon, tag, url, data }` —
  título curto com a categoria ("Vasco365 — Mercado da bola" /
  "Vasco365 — Pré-jogo"), corpo com a chamada real do artigo,
  ícone `https://vasco365.vercel.app/icon.svg`, `tag` = id do
  cluster, `url` = `https://vasco365.vercel.app/?artigo=<id>`.
  O app hoje não tem rota de detalhe (o detalhe é estado interno):
  o front da etapa seguinte lê `?artigo=<id>` ao abrir e mostra o
  detalhe daquele artigo; o clique na notificação abre `url`.

## Troca de nome do portal: Vasco News → Vasco365 (2026-12-11)

Autorização de Marlon (2026-12-11 ~12:50 -03): o portal agora se
chama **Vasco365** ("365 dias ligado no Vascão"); o front foi
renomeado na PR #55 e o link oficial é https://vasco365.vercel.app
(o endereço antigo vasnoticias.vercel.app continua existindo).
No backend, só o que é visível ao leitor / identificação pública
mudou: título da notificação push ("Vasco365 — …"), base padrão
dos links e do ícone do payload (`PUSH_APP_URL`, padrão
https://vasco365.vercel.app), User-Agent de coleta
(`Vasco365Bot/0.1`, agregador não-oficial), header de disclaimer
`X-Vasco365-Disclaimer` (o alias legado `X-Vasco-News-Disclaimer`
continua sendo enviado, para compatibilidade) e os documentos
voltados ao leitor (FAQ, política editorial, regulamento do
bolão). O caráter independente e não oficial permanece em todos
os avisos. Nomes internos NÃO mudaram: repositório, pacote npm,
banco, variáveis de ambiente e o histórico de decisões/migrations
seguem como estavam. Se `PUSH_APP_URL` estiver definida no Render
apontando para o domínio antigo, ela precisa ser atualizada (ou
removida, para valer o padrão novo) — a env tem precedência sobre
o padrão do código.

## Radar do Mercado da Bola — backend (2026-12-11)

Autorização de Marlon (2026-12-11 ~19:02–19:06 -03): aba nova do
portal (no lugar do Favoritos na barra fixa; favoritos migram para
a Config) com as movimentações de mercado acompanhadas em
**curadoria manual aprovada por ele** — nada de extração automática
publicando status de negociação. Esta etapa é só o backend
(migration 018, `src/mercado.ts`, rotas em `src/server.ts`); o front
vem depois que a PR mergear.

**Modelo:** `mercado_movimentacoes` — jogador, posição, clube
atual, direção (`chegando`/`saindo`), status, observação curta,
matéria relacionada opcional (`article_id`/`article_url`), foto só
como URL externa oficial (`photo_url` https, nunca baixar/hospedar;
sem foto, o front usa avatar de iniciais), ordem/destaque
(`sort_order`/`featured`), ativo/inativo. Status por direção:
chegando = sondado/negociando/encaminhado/contratado; saindo =
sondado/negociando/encaminhado/vendido. Combinação inválida não
grava (validação no servidor + CHECK na migration). **Seed vazio:**
nenhum jogador inventado; a primeira lista real entra pela
curadoria, aprovada pelo Marlon.

**Contrato para o front:**
- `GET /mercado` (alias `/api/mercado`), público →
  `{ chegando: [...], saindo: [...] }`, só ativas, fechadas
  (contratado/vendido) primeiro, depois destaque manual e
  atualização mais recente. Item: `{ id, player_name, position,
  current_club, direction, status, note, article_id, article_url,
  photo_url, sort_order, featured, active, created_at,
  updated_at }`. Sem cache: a lista é pequena e a curadoria reflete
  na hora.

**Curadoria (como é operada):** Marlon aprova a lista e as mudanças
no chat; a atualização é aplicada pelos endpoints administrativos
com o mesmo token dos takedowns (`INGEST_TOKEN`, nunca exibido) —
sem PR a cada contratação:
- `POST /admin/mercado` cria (201), `GET /admin/mercado` lista
  todas (inclusive inativas), `POST /admin/mercado/:id` edita
  (parcial), `POST /admin/mercado/:id/desativar` tira da leitura
  pública sem apagar, `POST /admin/mercado/:id/ativar` devolve
  (aliases `/api/admin/mercado/...`). Sem token: 401; sem
  `INGEST_TOKEN` no ambiente: 503; combinação status × direção
  inválida: 400 e nada grava.

## Suíte de testes determinística (2026-12-11)

Pedido do Marlon ("corrigir os erros e paralelo"): a suíte completa do
backend oscilava sob carga e tinha erros recorrentes que sujavam toda
auditoria. Causas e correções (só `test/` + `vitest.config.ts`, nenhum
comportamento de produto mudou):

- **Timeouts sob carga** (hooks do bolão/takedowns, subprocesso de seed
  do categories-items): os padrões do vitest (teste 5 s, hook 10 s,
  workers = nº de CPUs) não combinam com suíte de integração em banco
  compartilhado numa VM pequena — os testes já têm laços de espera
  legítimos de até 30 s. Config: `testTimeout`/`hookTimeout` de 60 s e
  `maxForks: 2` (a suíte continua paralela; menos contenção de
  CPU/locks e de estado global, ex.: edição 'open' única do bolão).
- **`youtube-feeds-live`**: 403 do YouTube (bloqueio anti-bot para IP
  de datacenter) derrubava a suíte. Agora 403 é indisponibilidade com
  skip explícito, como 429/5xx; 404/feed vazio/parse continuam
  falhando, e o parsing segue coberto por fixture
  (`test/youtube-rss.test.ts`).
- **Banco virgem**: `ai-cache` exigia artigo pré-existente e
  takedowns/feed-needs-review/fulltext/needs-review exigiam fontes do
  seed. Todos criam fixture própria (fonte/artigo) e apagam no fim —
  a suíte passa em banco só-migrate, sem semear artigo à mão.
- **Colisão de e-mails do bolão**: b1/b3/b3-parte2 usavam os mesmos
  `usuario-a/b/c@exemplo.local` em paralelo (`users.email` é UNIQUE →
  409 intermitente). E-mails agora são por arquivo e há pré-limpeza
  por e-mail (resto de rodada interrompida) em b0/b1/b3/b3-parte2,
  como b4/b5 já faziam.
- **Skip silencioso**: `test/global-setup.ts` — `DATABASE_URL`
  definida mas banco inacessível falha claro e imediato (nada de
  verde falso); sem `DATABASE_URL`, aviso grande no relatório e os
  testes de DB pulam de propósito.
- **Corrida no status do sync do bolão** (bug real de produto, achado
  pela suíte): `GET /bolao/admin/sync/status` consultava o banco
  antes de ler `running`/`last_run` da memória; rodada terminando no
  meio devolvia "terminou" com contagem defasada. Snapshot da memória
  agora vem primeiro (`src/server.ts`).
- **Deadlock na apuração do bolão** (bug real de produto, achado pela
  suíte): `scoreBolaoMatch` abortava com `deadlock detected` sob
  concorrência, sem retry. Agora repete até 3× em 40P01/40001 — a
  transação abortada sofreu rollback inteiro, repetir é idempotente
  (`src/bolao/score.ts`).

## Não-bloqueantes das auditorias #57/#58 resolvidos (2026-12-11)

Pedido do Marlon ("resolva os não bloqueantes"):

- **Timing do `ingest-async`**: a asserção `< 300 ms` de parede
  oscilava sob carga extrema (459 ms numa VM saturada, rota correta).
  O teste agora prende a ingestão mockada num gate que só ele libera
  e exige a resposta 202 com a ingestão ainda presa — se a rota
  voltar a ser síncrona, a resposta nunca volta e o teste falha.
  Determinístico, sem relógio, sem enfraquecer a prova.
- **Mensagem do `global-setup`**: incluía `String(err)` da conexão.
  Agora só o código do erro (validado por formato) entra na mensagem
  (`safeConnectionErrorDetail`); URL/senha nunca aparecem, mesmo se
  o driver um dia incluir a connection string no erro. Coberto por
  `test/global-setup.test.ts`.
- **Radar — testes dedicados**: curadoria sem `INGEST_TOKEN` no
  ambiente → 503 e `article_id` inexistente → 400 (criação e
  edição, nada gravado) viraram testes permanentes em
  `test/mercado.test.ts` (antes, só sonda de auditoria).
- **Radar — edição com trava de linha**: `updateMovimentacao` lê,
  valida o resultado mesclado e grava numa transação com
  `SELECT ... FOR UPDATE`. Edições simultâneas serializam; a segunda
  relê o estado editado e a combinação inválida é recusada pela
  validação, não pelo CHECK. Comportamento externo inalterado.

Trade-offs aceitos, registrados para não reabrir sem decisão nova:
o alias legado `X-Vasco-News-Disclaimer` continua sendo enviado
(remover só quando não houver consumidor do nome antigo);
`photo_url` do Radar e o endpoint de assinatura push aceitam
qualquer host https (só a curadoria com token grava foto, e a lista
é aprovada pelo Marlon; restringir hosts é endurecimento futuro);
`maxForks: 2` troca velocidade da suíte por determinismo; regra de
robots.txt que nomeie o bot antigo (`VascoNewsBot`) não casa mais
com o `Vasco365Bot` — inerente à troca de identidade, regras `*`
seguem respeitadas; o skip explícito do `youtube-feeds-live` em 403
segue como está (404/vazio/parse continuam falhando).

## Deadlocks residuais sob carga paralela (2026-12-11)

Follow-up das auditorias da PR #60, pedido do Marlon ("quero"
resolver): sob carga paralela extrema, três sintomas da mesma
família — a apuração do bolão esgotou o retry antigo (3
tentativas, espera fixa de 100/200 ms, PR #58) e morreu com
`deadlock detected`; o hook do `fulltext` teve deadlock em
`storeArticle`/`createSingletonCluster`, sem retry nenhum; o
ranking do bolão respondeu 500 uma vez (leitura pura, deadlock
transitório vazando como erro).

Correção: helper compartilhado `src/db-retry.ts`
(`withDeadlockRetry` / `queryWithDeadlockRetry`) — só repete
40P01/40001, com backoff exponencial e jitter total (as vítimas
não repetem juntas na mesma ordem, que era o modo de esgotar o
retry antigo), 8 tentativas por padrão. Qualquer outro erro
propaga na primeira tentativa: 23505 continua sendo duplicata na
ingestão, nada é mascarado. A unidade repetida é sempre atômica
e idempotente (rollback inteiro da vítima): transação completa
na apuração (`scoreBolaoMatch`), na retenção (`runRetention`) e
na rodada de clustering da inteligência (`runClustering`, que
apaga/reinsere `article_clusters` — a outra ponta do ciclo com a
ingestão); statement autocommit um a um na escrita da ingestão
(`storeArticle`, `createSingletonCluster(s)`, `storeVideo`);
leitura pura no ranking (tentativas curtas, caminho público).

Ordem de locks investigada: não há inversão corrigível num ponto
único — os ciclos nascem de transações legítimas tocando as
mesmas tabelas com FK em ordens diferentes por natureza (ingestão
insere artigo→categoria→cluster; retenção apaga
scores→categorias→vínculos→artigos; inteligência apaga vínculos e
reinsere). A rede de segurança é o retry com jitter; a ordem
interna de cada caminho já é consistente consigo mesma.
Comportamento externo inalterado: mesmas respostas, mesmos
registros, nenhuma duplicação. Coberto por
`test/db-retry.test.ts` (unidade + deadlock real em ordem
inversa no Postgres).

## Baixos riscos residuais das auditorias da PR #61 (2026-12-12)

Pedido do Marlon ("agora resolva os baixos riscos junto com
auditoria. Imediatamente"): os achados não-bloqueantes das duas
auditorias da PR #61, resolvidos sem mudar comportamento externo.

- **Leituras vizinhas com retry de deadlock**: `findSimilarInWindow`
  e o contexto da rodada (`loadDbContext`, `updateSourceStatus`) em
  `src/ingest/run.ts`; `isArticleTakenDown`/`isVideoTakenDown` e os
  demais statements de `src/ingest/takedowns.ts` (o fail-open
  documentado continua, só depois de esgotar as tentativas);
  pré-checagens do `storeVideo` (`hasSameTitleVideo` e mesmo
  `video_id`) em `src/ingest/youtube-rss.ts`; leitura inicial do
  `classifyAll` e os statements de `src/intelligence/store.ts`.
  Leituras usam tentativas curtas (`READ_DEADLOCK_RETRY_OPTIONS`,
  5 tentativas, mesmo padrão do ranking); escritas usam o padrão
  do helper. Unidade de repetição: statement autocommit um a um —
  a rodada de classificação NÃO repete inteira (chamaria o LLM de
  novo, com custo); as escritas dela são upserts idempotentes e a
  substituição de categorias já era delete+insert sem transação
  (cada statement repete sozinho; nada parcial novo). As leituras
  iniciais do clustering ficam sem retry próprio de propósito:
  estão dentro da repetição da rodada inteira (`runClustering`).
  Só 40P01/40001 repetem; erro real propaga na primeira tentativa.
- **Statements crus dos testes de integração**: todo `pool.query`
  direto dos arquivos de teste de integração virou
  `queryWithDeadlockRetry(pool, ...)` — `pool.query` é sempre
  autocommit, então repetir o statement é seguro e não mascara
  falha de produto (asserção nenhuma mudou; erro que não é
  deadlock, ex.: 23505 esperado, propaga igual). Transações
  explícitas via `client.query` ficaram intocadas, como manda o
  helper. Era a família do INSERT cru do `bolao-b0` que morreu por
  deadlock numa rodada da base na auditoria da #61.
- **Probe dos testes sem credencial**: o aviso "Postgres
  indisponivel" de todos os arquivos de integração imprimia
  `String(err)`; agora imprime só o código do erro
  (`safeConnectionErrorDetail`, mesmo padrão do `global-setup` da
  PR #60) — URL/senha nunca aparecem, mesmo se o driver um dia
  incluir a connection string na mensagem. Os `String(err)`
  restantes nos testes são comparações internas (corrida de DDL
  conhecida), nunca impressos.
- **Tabela do teste de deadlock real**: `deadlock_retry_probe`
  compartilhada ficava no banco de teste (só as linhas eram
  limpas). Agora o nome é único por rodada
  (`deadlock_retry_probe_<pid>_<aleatório>`) e o `afterAll` dá
  DROP — sem resíduo e sem derrubar rodada paralela no mesmo
  banco.

Coberto por testes novos em `test/db-retry.test.ts` (leituras
vizinhas repetem em deadlock com pool falso; fail-open do takedown
preservado após esgotar; `classifyAll` repete só a leitura).
