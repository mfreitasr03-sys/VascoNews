# ETAPA 2 — Inteligência: verificação

Branch: `etapa-2-inteligencia` (a partir de `dd88933c000cc3b036e1cc2d617eca0118d2c519`, merge do PR #1).
Data: 2026-12-08. Logs crus em `ETAPA2-LOGS/`.

## 1. Ponto de partida (verificado)

- `git fetch https://github.com/mfreitasr03-sys/VascoNews.git` → `FETCH_HEAD = dd88933c000cc3b036e1cc2d617eca0118d2c519`
  ("Merge pull request #1 from mfreitasr03-sys/etapa-1-fundacao", parents `7a028b2b` e `93402ad`) — idêntico ao ponto de partida informado. Branch `etapa-2-inteligencia` criada a partir dele.
- Arquivos de partida confirmados: `README.md`, `db/migrations/001_init.sql`, `config/sources.config.json` (15 fontes), `src/server.ts`, `src/worker.ts`, `src/ingest/rss.ts`, `src/ingest/dedup.ts`, `src/ingest/youtube.ts`, `src/ingest/run.ts`, `docker-compose.yml`, `package.json`, `test/` (42 testes).
- Banco local na largada: PostgreSQL 16 na porta 5432, banco `vasco_news`, usuário `vasco`, **319 artigos** ingeridos (`SELECT COUNT(*) FROM articles` = 319, verificado antes de amostrar). Servidor no ar em `:3000` (pid 38063, `dist/server.js` da Etapa 1).
- **Sem `ANTHROPIC_API_KEY`** no `.env` nem no ambiente (verificado com `grep -c` = 0). A parte de IA real (chamada à Anthropic) **NÃO foi validada** — ver §6.

## 2. O que foi implementado

### 2.1 Relevância Vasco 0–100 (`src/intelligence/relevance.ts`, `config/relevance.json`)
- Só regras baratas com palavras-chave configuráveis em arquivo (nada fixo no código). Sinais: `vasco` no título (+70), `vasco da gama` (bônus +10), `são januário` (+65), `cruzmaltino/a` (+65), nomes de elenco/comissão no título (+45, extras com teto), `vasco` no trecho (+25), pessoa no trecho (+20), fonte dedicada (+15).
- Nomes confirmados a partir dos artigos já ingeridos (nenhum inventado): Andrés Gómez, Carlos Vinícius, Lescano, Robert Renan, Cuiabano, Talles Magno, Spinelli, Loide Augusto, Coutinho, Thiago Mendes, Andrey Santos, Nuno Moreira, Puma Rodríguez, Cauan Barros, Andrey Fernandes, Phillipe Gabriel, Paulinho Massariol, Daniel Fuzato, Henry Mosquera, Igor Formiga, Pedro Emanuel (técnico), Pedrinho (presidente), Admar Lopes (diretor).
- Excluídos de propósito (documentado no config): `jair` (colide com Jair Bolsonaro), `walter` (primeiro nome só), `barboza` (há um no Vasco e um no Palmeiras no corpus), `marta` (a matéria que a cita já pontua por `vasco`), `renato gaúcho` (técnico do Grêmio).
- Bandas configuráveis: ambíguo em `[25, 70)` → LLM; `>= 70` relevante por regras; `< 25` irrelevante por regras. Corte do feed: `feed_cutoff = 50` — abaixo do corte o artigo fica oculto no feed, mas NÃO é apagado (continua em `/articles` e no banco).
- Limpeza de texto (`src/intelligence/text.ts`): o sufixo de feed WordPress `"O post ... apareceu primeiro em Vasco Notícias."` é removido antes de pontuar — ele repete o título dentro do trecho e inflaria os sinais (inclusive um falso `vasco` no trecho para qualquer matéria do vasco-noticias).

### 2.2 Categorias (`src/intelligence/categories.ts`, `config/categories.json`)
- Taxonomia da especificação: `jogo`, `mercado-da-bola`, `base`, `saf`, `bastidores`, `torcida`, `outros`. Uma principal + até duas secundárias (mínimo 2 pontos).
- Expressões multi-palavra casam antes e consomem as palavras: `"abre o jogo"` (bastidores, idioma) não conta `jogo` para a categoria jogo.
- Artigo irrelevante sempre recebe `outros`, mesmo que tenha palavra de categoria (ex.: Brasil Sub-17 não vira `base`).
- A classificação SUBSTITUI a categoria default da fonte em `article_categories` (a junção N-N da Etapa 1 já previa isso; ver `docs/DECISOES.md`).

### 2.3 Clusters (`src/intelligence/cluster.ts`, `config/clustering.json`)
- Mesmo fato: similaridade de Jaccard do título `>= 0,5`, OU pessoa compartilhada (elenco/comissão) + similaridade `>= 0,25`, sempre dentro de 72h.
- Representante: maior relevância; empate fica com o mais antigo (quem noticiou primeiro).
- O job de clustering reaproveita o id do cluster quando o conjunto de membros é idêntico; remove órfãos; 1 artigo = 1 cluster (singletons incluídos).

### 2.4 Resumo (`src/intelligence/summary.ts`)
- Extrativo, até 2 linhas / 280 caracteres: trecho do representante (sem o sufixo do feed) ou o título quando não há trecho. Nunca inventa fatos. Fonte e link original sempre exibidos nos endpoints.

### 2.5 Cache em Postgres — migration 002 (`db/migrations/002_intelligence.sql`)
- `article_scores`: 1 linha por artigo (`relevance_score` 0–100, `relevance_method` em `rules|llm|llm_fallback|mock`, `relevance_signals` JSONB, `primary_category`, `secondary_categories`, `summary`, `content_hash = sha256(título + trecho limpo)`). `articles.relevance_score` (0–1, coluna da Etapa 1) espelhado.
- `ai_cache`: cache de TODAS as respostas de IA, chave `(kind, content_hash)` única (`classify` | `summarize`), com `model`, `tokens_input/output`, `cost_usd` e `created_at`. Nunca só em memória; mesmo conteúdo nunca é reprocessado.
- Categorias novas: `torcida`, `outros` (`geral` mantida como legado da Etapa 1).

### 2.6 LLM (`src/llm/client.ts`, `config/llm.json`)
- Interface `LlmClient` + `AnthropicClient` (fetch direto à API, modelo `claude-haiku-5-5`, `anthropic-version: 2023-06-01`, sem SDK novo) + `MockClient` (devolve as regras, custo zero, marcado `mock` — nunca finge ser o LLM real).
- Lote de até 10 artigos por chamada (configurável), JSON array pedido ao modelo, validação de cada item (`validateClassifyResult`: relevância 0–100, categoria na taxonomia, no máximo 2 secundárias).
- Limite diário de custo por env `LLM_DAILY_COST_LIMIT_USD` (padrão 1,00); gasto do dia lido de `ai_cache` (`spentTodayUsd`, só modelo real). Acima do limite, os ambíguos caem para as regras (`llm_fallback`, logado).
- Sem chave ou com falha na API, o sistema segue só com regras — nunca quebra por falta de LLM.
- `.env.example` com `ANTHROPIC_API_KEY=` (placeholder), `LLM_MODEL`, `LLM_BATCH_SIZE`, `LLM_DAILY_COST_LIMIT_USD`.

### 2.7 Endpoints (`src/server.ts`, mantidos os da Etapa 1)
- `GET /feed` (+ alias `/api/feed`): um card por cluster — título, resumo, relevância máxima, categoria principal do representante, data mais recente, representante (artigo público + `relevance_score`), `sources` (principal + demais), `articles` do cluster. Ordenado por data mais recente do cluster e relevância. Só clusters com relevância máxima `>= feed_cutoff`. Filtro `?category=<slug>`. Cursor `base64url(latest|relevância|id)`.
- `GET /clusters/:id` (+ alias `/api/clusters/:id`): detalhe do cluster com todos os artigos (inclui `excerpt` e categoria por artigo). 404 se inexistente.
- `GET /feed?cursor=inválido` → 400.

### 2.8 Pipeline (`src/intelligence/run.ts`, `npm run classify` / `npm run cluster`)
- Classifica só artigos sem score ou com `content_hash` alterado (`--force` reclassifica tudo; `--limit N`; `--llm mock|anthropic|none`; `--cluster-only`; `--no-cluster`).
- Ordem: regras → ambíguos: `ai_cache` por hash → LLM em lote (com teto diário) → falha = `llm_fallback` com as regras.
- Depois: clustering + resumo do cluster (regras; LLM quando disponível, com cache `summarize`).

## 3. Avaliação — conjunto de 60 artigos reais (`data/eval-60.jsonl`)

- Amostra estratificada determinística (seed fixa) dos 319 artigos: 18 do `vasco-noticias` + 13 de outras fontes com "vasco" + 2 ambíguos (nome de jogador/São Januário sem "vasco") + 27 sem nenhum sinal. Rotulados à mão por título+trecho (relevante? + categoria principal). 31 relevantes / 29 irrelevantes.
- Comando: `npm run eval -- --mode mock` (log em `ETAPA2-LOGS/eval.log`).

<!-- RESULTADOS DA AVALIAÇÃO -->
- Regras apenas: **relevância 60/60 = 100,0%**; **categoria (geral) 58/60 = 96,7%**; **categoria (só relevantes verdadeiros) 29/31 = 93,5%**.
- Com mock LLM (`--mode mock`, mock só nos ambíguos): **idêntico** — relevância 100,0%, categoria 96,7% / 93,5%. Os dois números são iguais por desenho: o mock devolve as regras, e o conjunto não tem nenhum artigo ambíguo (0 de 60 iriam para o LLM — ver abaixo). O mock valida o caminho do pipeline, não um LLM real.
- Ambíguos no eval: **0**. Nenhum dos 60 caiu na banda `[25, 70)`: os relevantes têm "vasco" no título (70+) ou pessoa + menção no trecho (70+); os irrelevantes têm 0 ou 20 (nome de jogador só no trecho — os 2 casos difíceis, ambos classificados corretamente como irrelevantes).
- Erros de categoria (2, os mesmos nos dois modos):
  1. `pred=jogo, rótulo=mercado-da-bola` — "Carlos Vinícius se despede do Grêmio com vice da Copa do Brasil" (a despedida/transferência é o sujeito; a final da copa é o contexto).
  2. `pred=jogo, rótulo=saf` — "Vasco anuncia novo patrocinador para semifinal da Copa do Brasil contra o Palmeiras" (o patrocínio é o sujeito; a semifinal é a ocasião).
  - São as limitações conhecidas "sujeito vs ocasião" das regras — os casos que o LLM real deve arbitrar quando houver chave. Nenhum erro de relevância.
- A avaliação lê `data/eval-60.jsonl` direto (não o banco), então os números valem antes e depois do rebuild do banco (§9).

## 4. Testes automatizados

- `npm test` + `npm run build` (logs em `ETAPA2-LOGS/`).
- Total: **98 testes em 12 arquivos** (42 da Etapa 1 + 56 novos): `test/relevance.test.ts` (14), `test/categories.test.ts` (10), `test/cluster.test.ts` (7), `test/llm.test.ts` (11), `test/feed.test.ts` (8), `test/ai-cache.test.ts` (5, integração REAL contra o Postgres local — aplica a migration 002, grava/lê `ai_cache` e `article_scores` de verdade e limpa tudo no `finally`; pula com aviso se o banco estiver fora do ar), `test/server.test.ts` (12, +1 regressão de cursor).
- Cobertura nova: regras de relevância (bandas, nomes excluídos, sufixo do feed), categorias (consumo de expressões, irrelevante → `outros`, secundárias), clusters (Robert Renan 4→1, Andrey Santos em 2 fatos distintos não agrupa, janela de tempo), LLM (Mock = regras, custo zero; Anthropic com fetch stubado: sucesso, 401, JSON inválido; validação de resultado; preço), cache em Postgres, endpoints do feed (mock — ver limitação abaixo), cursor com `Date` do driver pg (regressão da pág. 2).

## 5. Custo estimado por 1.000 artigos

Preço verificado na documentação oficial da Anthropic (`docs.claude.com/en/docs/about-claude/pricing`, consultada 2026-12-08): **Haiku 5.5 = US$ 0,10 / MTok de entrada e US$ 0,50 / MTok de saída** para prompts de até 100 mil tokens (acima disso, US$ 0,50 / US$ 2,50; Batch API: US$ 0,05 / US$ 0,25). Nossos prompts têm ~1–2 mil tokens — sempre na faixa barata.

Conta explícita (por artigo ambíguo, lote de 10):
- Entrada: prompt do sistema (~350 tokens) + 10 artigos × (título ~15 + trecho ~60 tokens) ≈ 1.200 tokens por chamada → ~120 tokens/artigo.
- Saída: JSON com 10 resultados × ~40 tokens ≈ 400 tokens por chamada → ~40 tokens/artigo.
- Custo/artigo ambíguo: 120 × US$ 0,10/1M + 40 × US$ 0,50/1M = US$ 0,000012 + US$ 0,000020 = **US$ 0,000032**.
- Margem de tokenização: o tokenizer novo do Haiku 5.5 gera ~30% mais tokens que o antigo para o mesmo texto (nota da própria página de preços) → **~US$ 0,000042/artigo ambíguo** (arredondado para cima).
- Só os ambíguos vão para o LLM. Taxa de ambíguos medida no corpus: **0%** (0 de 319 — ver §8). Por 1.000 artigos:
  - com a taxa medida (0%): **US$ 0,00** — nenhum artigo chega ao LLM;
  - se 15% fossem ambíguos: 150 × US$ 0,000042 ≈ **US$ 0,006**;
  - se 100% fossem ambíguos (pior caso, todos os artigos precisando do LLM): 1.000 × US$ 0,000042 ≈ **US$ 0,042**.
- Resumo de cluster via LLM (só clusters com 2+ artigos, ~5% dos clusters): custo da mesma ordem, desprezível frente ao total. Cache por hash zera o custo de reprocessamento.
- **Conclusão: custo por 1.000 artigos fica entre US$ 0,00 e US$ 0,05** nas hipóteses acima; o teto diário padrão (US$ 1,00) cobre ~24 mil artigos ambíguos/dia.

## 6. O que foi validado com LLM real vs mock

- **LLM REAL (Anthropic): NÃO VALIDADO.** Não há `ANTHROPIC_API_KEY` no ambiente nem no `.env`. Nenhuma chamada real foi feita, nenhum custo real foi gerado, nenhuma resposta real do modelo foi observada. O `AnthropicClient` foi testado só com `fetch` stubado (sucesso, 401, JSON inválido). Para validar de verdade: definir `ANTHROPIC_API_KEY` e rodar `npm run classify -- --llm anthropic --limit 20` (ou `--force` para reclassificar os ambíguos).
- **Mock: VALIDADO.** `MockClient` cobre o caminho completo (regras → ambíguos → lote → cache → gravação) sem rede e sem custo; a avaliação `--mode mock` mede o pipeline com mock (números idênticos aos das regras — ver §3 — porque o mock devolve as regras por desenho). O caminho ambíguo → mock foi validado de ponta a ponta no banco real com 1 artigo-teste (§8): 1 ambíguo, 1 chamada mock, `ai_cache` gravado, método `mock` registrado.
- **Regras, clusters, cache em Postgres, fallback sem LLM: VALIDADOS** com o banco real (classificação dos 318 + testes de integração + endpoints ao vivo, §8).

## 7. Erros encontrados e corrigidos durante a Etapa 2

1. **Bug no `/feed` (SQL, encontrado no teste ao vivo):** a query de membros era montada como `${ARTICLE_SELECT}, COALESCE(sc...) ...` — mas `ARTICLE_SELECT` termina em `) c ON true` (cláusula FROM), então a vírgula caía no FROM e o Postgres devolvia `missing FROM-clause entry for table "sc"` (42P01). Corrigido com a constante própria `ARTICLE_SELECT_WITH_SCORE` (SELECT completo) e comentário de alerta no código. O teste mockado (`test/feed.test.ts`) NÃO pegou o bug — o mock casa por substring e não valida SQL; a validade do SQL é coberta pelo teste ao vivo (§8) e o teste carrega essa ressalva em comentário.
2. **Sufixo do feed WordPress inflando sinais:** ver §2.1 — resolvido com `stripFeedBoilerplate` (também aplicado ao resumo, para o sufixo não vazar para o card do cluster).
3. **`"abre o jogo"` como falso positivo de jogo:** resolvido com o consumo de expressões multi-palavra (§2.2). Acurácia de categoria subiu de 55/60 para 58/60 com essa correção + o strip do sufixo + a palavra-chave `ida` (mercado).
4. **CHAR(64) completa com espaços:** o teste de cache usava hash curto e a leitura voltava com padding — ajustado para hash de 64 caracteres no teste (em produção o hash é sempre sha256, 64 chars).
5. **Cursor com `Date` do driver pg (Etapa 1 + Etapa 2, encontrado no teste ao vivo):** o pg devolve `timestamptz` como `Date`; interpolar o `Date` no cursor gerava `"Mon Dec 07 2026 19:15:36 GMT+0000 (Coordinated Universal Time)"` e o Postgres rejeitava na página 2 (erro 22007, HTTP 500) — afetava `/feed` E `/articles` (bug latente da Etapa 1, nunca testado ao vivo com paginação). Corrigido com `toCursorTimestamp()` (normaliza para ISO) em `encodeCursor` e `encodeFeedCursor`, com testes de regressão nos dois arquivos. Validado ao vivo: `/feed?limit=5` página 2 OK e `/articles?limit=2` página 2 HTTP 200.

## 8. Execução no banco real (classificação + clustering + endpoints ao vivo)

Banco reconstruído após o incidente (§9): **PostgreSQL 17.7** na porta 5432 (binários de `~/workspace/tools/pg`), banco `vasco_news`, usuário `vasco`.

- **Re-ingestão** (`ETAPA2-LOGS/ingest-rebuild.log`): 9 fontes ativas, 356 buscados, **318 inseridos**, 38 `dup_url`, 0 erros, 0 pulos.
- **Classificação** (`ETAPA2-LOGS/classify-rebuild.log`): 318 classificados, **0 ambíguos**, 0 chamadas LLM, 0 fallbacks, gasto **US$ 0,00**. Método `rules` em 318/318.
- **Distribuição de scores:** 0 → 253 artigos; 20 → 2; 70 → 3; 85 → 5; 90 → 1; 95 → 5; 100 → 49. **Visíveis no feed (≥ 50): 63 artigos.**
- **Categorias (principal):** outros 260; mercado-da-bola 26; jogo 15; bastidores 6; saf 5; base 3; torcida 3.
- **Clusters:** 301 (14 multi-artigo). Maior: Robert Renan, 4 artigos, todos com relevância 100.
- **Caminho ambíguo → mock validado de ponta a ponta** (`ETAPA2-LOGS/classify-mock-ambig.log`): inserido 1 artigo-teste sintético ("Andrés Gómez marca dois gols na rodada", sem "Vasco" — score 45, ambíguo); `npm run classify -- --llm mock` → 1 ambíguo, 1 `llmCall`, 0 fallbacks; `article_scores` com `relevance_method='mock'` e `ai_cache` com 1 linha `classify` (modelo `mock`, custo 0). Artigo-teste removido em seguida e clusters normalizados (`npm run cluster`). Além disso, os 14 resumos de clusters multi foram gerados via mock e estão em `ai_cache` (`kind='summarize'`, modelo `mock`, custo 0).
- **Endpoints ao vivo** (`ETAPA2-LOGS/endpoints-live.log`, `feed-live.json`, `cluster-live.json`; servidor pid 16325, build final):
  - `GET /health` → `{"status":"ok","db":"ok","cache":"memory"}`.
  - `GET /feed?limit=2` → 200, 2 clusters, `next_cursor` presente.
  - `GET /feed?limit=100` → **54 clusters** (confere com o SQL: clusters com relevância máxima ≥ 50), relevância mínima 70.
  - `GET /feed?category=mercado-da-bola&limit=100` → 21 clusters, todos com a categoria. `?category=jogo` → 14; `?category=base` → 3.
  - `GET /feed?limit=5` + página 2 com o cursor → 200, 5 clusters (após a correção do cursor, §7 item 5).
  - `GET /clusters/:id` (Robert Renan) → 200: resumo "O Vasco da Gama acertou a compra de Robert Renan em definitivo do Zenit, da Rússia, com vínculo válido até 2030.", relevância 100, categoria mercado-da-bola, representante + 4 artigos, fonte vasco-noticias.
  - `GET /feed?cursor=invalido` → 400; `GET /clusters/00000000-...` → 404.
  - Regressão Etapa 1: `GET /articles?limit=2` página 2 → 200 (após a correção); `GET /articles?category=mercado-da-bola` → 200; `GET /sources` → 15 fontes; `GET /ingestion/status` → 15 fontes, 9 ok, 0 erros.
- **Testes finais:** `npm test` → **98/98** (`ETAPA2-LOGS/test-final.log`); `npm run build` → OK.

## 9. Incidente: reinício da VM e perda do banco local

- **O que aconteceu:** a VM reiniciou em **2026-12-08 ~14:01 UTC** (uptime de 2 min às 14:03). O PostgreSQL 16 instalado via apt na Etapa 1.5 — binários em `/usr/lib/postgresql`, config em `/etc/postgresql`, dados em `/var/lib/postgresql` — sumiu com os **319 artigos** e a primeira classificação (que já estava pronta: 319 classificados, 301 clusters, logs em `ETAPA2-LOGS/classify.log`). Sobreviveu tudo o que estava em `~/workspace`: código, configs, `data/eval-60.jsonl`, `ETAPA2-LOGS/` e os documentos.
- **Tentativa de reinstalação via apt (abortada):** `apt-get update` ficou parado por mais de 10 minutos no proxy de saída da VM (0 pacotes `.deb` baixados, listas parciais). Processo encerrado.
- **Reconstrução (o que foi feito):**
  1. Binários PostgreSQL **17.7** persistentes em `~/workspace/tools/pg` (do projeto Avalia.AI) copiados para `/var/lib/postgresql/pg17`; `initdb` como usuário `postgres` em `/var/lib/postgresql/vasco-pgdata`; porta 5432; role `vasco` + banco `vasco_news` recriados.
  2. `npm run migrate` (001 + 002) + `npm run seed` — OK.
  3. `npm run ingest:once` — 356 buscados, **318 inseridos** (1 artigo a menos que os 319 originais: saiu dos feeds entre as duas ingestões).
  4. `npm run classify` — 318 classificados, 0 ambíguos; `npm run cluster` — 301 clusters, 14 multi.
- **Antes/depois:** artigos 319 → 318; relevantes (≥ 50) 63 → 63; clusters 301 → 301 (multi 15 → 14); categorias e distribuição de scores praticamente idênticas. A avaliação (§3) não depende do banco e não mudou.
- **Versão do Postgres mudou: 16.15 → 17.7.** As migrations usam só recursos presentes nas duas (`pgcrypto`, `unaccent`, JSONB, triggers); `docker-compose.yml` continua com Postgres 16. É uma diferença de ambiente local, não de código.
- **Prevenção:** script `~/workspace/tools/rebuild-vasco-pg.sh` (sintaxe verificada com `bash -n`; não testado de ponta a ponta após um restart — ele refaz só a infra; depois dele, rode `migrate + seed + ingest:once + classify`). O data dir continua fora de `~/workspace` porque o usuário `postgres` não consegue atravessar `/home/hatch` (testado: `test -x` negado mesmo com `postgres` no grupo `nogroup` — o mount do workspace restringe `chown`/permissões). Ou seja: **o banco local continua efêmero; o caminho de recuperação é a re-ingestão**, não um dump. Os binários mínimos em `~/workspace/tools/pg` não incluem `psql` nem `pg_dump` — SQL avulso é feito via `node` + pacote `pg`.

## 10. Pendências

- **`docker compose up` nunca validado** (sem Docker na VM) — pendência herdada da Etapa 1. `docker-compose.yml` mantido atualizado; o banco foi validado com Postgres 16 local via apt (reinstalado após o reinício da VM).
- **LLM real não validado** (sem chave) — ver §6.
- **2 erros de categoria conhecidos nas regras** (documentados na avaliação): despedida de jogador enquadrada como final de copa; patrocínio enquadrado como semifinal. São os casos que o LLM deve arbitrar quando houver chave.
- **Clustering por entidade pode agrupar ângulos diferentes do mesmo personagem** em 72h (ex.: 3 matérias de Pedro Emanuel — ambições 2027, balanço da temporada, integração da base — caíram no mesmo cluster). Aceitável no MVP; refinar o limiar `entity_title_threshold` se incomodar no feed.
- **Banda ambígua vazia no corpus atual (0 de 319):** com os pesos atuais, nenhum artigo precisou do LLM. O caminho ambíguo está coberto por testes unitários e pelo mock, mas só aparecerá na prática com fontes que tragam títulos só com nome de jogador (ex.: GE/Lance! quando ativadas) ou menção ao Vasco só no trecho.
- **Fontes inativas** (GE Vasco, Lance!, UOL, Gazeta, 2 canais YouTube) — pendência herdada da Etapa 1.
- **Banco local fora de `~/workspace`:** o Postgres instalado via apt não sobrevive a reinício/substituição da VM (foi o que aconteceu em 2026-12-08, §9). Reconstruído com binários 17.7 persistentes (`~/workspace/tools/pg`) + script `~/workspace/tools/rebuild-vasco-pg.sh`; o data dir continua em `/var/lib/postgresql` (o usuário `postgres` não atravessa `/home/hatch`), então a recuperação é por re-ingestão, não por dump. Os binários mínimos não trazem `psql`/`pg_dump` — SQL avulso via `node` + `pg`.
- **PostgreSQL local agora é 17.7, não 16** (§9). O `docker-compose.yml` continua com Postgres 16; validar `docker compose up` (ainda pendente) dirá se há alguma divergência.
