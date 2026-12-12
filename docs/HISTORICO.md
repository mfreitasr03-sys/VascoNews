# Histórico de construção — Vasco365

> Diário de etapas que antes ocupava o README principal, preservado na íntegra.

---

# Vasco365 — Etapas 1, 2 e 3: Fundação + Inteligência + App (PWA)

Agregador **independente (não oficial)** de notícias, vídeos e redes sobre o
Vasco da Gama em um único feed rápido e limpo.

> **Aviso:** este projeto **não é oficial** e não tem vínculo com o Club de
> Regatas Vasco da Gama. Não usamos o escudo nem marcas oficiais de forma que
> sugira vínculo. Exibimos apenas título, trecho curto (até 280 caracteres),
> miniatura e link para a fonte original — nunca o texto completo.

## O que foi feito (Etapa 1)

- **Schema PostgreSQL** (`db/migrations/001_init.sql`, idempotente): `sources`,
  `articles`, `categories`, `article_categories` (junção N-N),
  `clusters`, `article_clusters` (apoio ao agrupamento),
  `users`, `favorites`, `preferences`. Índices por data, fonte e busca
  full-text em português (`tsvector` + GIN). Trigger mantém o `search_vector`.
- **Ingestão RSS** de 10 fontes verificadas (ver `config/sources.config.json`),
  com checagem de `robots.txt` (cache 24h), normalização, dedup por hash da
  URL + similaridade de título (Jaccard, threshold 0,85, janela 48h) e vínculo
  básico de cluster. O Netvasco (10ª fonte) entra com filtro de Fonte: só
  matérias republicadas de GE, X, Lance, UOL ou Gazeta (migration 010).
- **Ingestão YouTube** via Data API v3 (canais configuráveis; sem
  `YOUTUBE_API_KEY` o ingestor apenas loga `skipped` e não quebra).
- **Worker agendado** a cada 10 min (`node-cron`, sem depender de cron do SO),
  com limite de 3 fontes em paralelo e registro de falhas por fonte
  (`sources.last_error`).
- **API Fastify** com contrato mínimo: `GET /health`, `GET /articles`,
  `GET /sources`, `GET /ingestion/status` (+ aliases `/api/*` e detalhe por
  id, busca `q` em português e relacionados por cluster).
- **Cache**: Redis quando disponível, com fallback automático para memória.
- **Testes**: 42 testes automatizados (vitest), sem depender de rede externa.
- **Infra**: `docker-compose.yml` (Postgres 16, Redis 7, app, worker) e
  `Dockerfile`.

## Etapa 2 — Inteligência

Verificação completa em [`ETAPA2-VERIFICACAO.md`](ETAPA2-VERIFICACAO.md)
(logs da época removidos do repositório na limpeza). Resumo:

- **Relevância Vasco 0–100** por regras baratas com palavras-chave
  configuráveis (`config/relevance.json`: `vasco`, São Januário, nomes de
  elenco/comissão confirmados nos artigos ingeridos — nada fixo no código).
  Banda ambígua `[25, 70)` vai para o LLM; fora dela, valem as regras.
  Corte do feed: 50 — abaixo do corte o artigo some do feed, mas não é
  apagado.
- **Categorias**: `jogo`, `mercado-da-bola`, `base`, `saf`, `bastidores`,
  `torcida`, `outros` (principal + até 2 secundárias, em
  `config/categories.json`). Artigo irrelevante sempre cai em `outros`.
- **Clusters**: mesmo fato por similaridade de título (Jaccard `≥ 0,5`) ou
  pessoa compartilhada + similaridade `≥ 0,25`, em janela de 72h
  (`config/clustering.json`). Representante = maior relevância.
- **Resumo** de até 2 linhas, extrativo (trecho do representante ou título),
  nunca inventa fatos. Fonte e link original sempre exibidos.
- **Cache em Postgres** (migration `002_intelligence.sql`): `article_scores`
  (classificação por artigo + `content_hash`) e `ai_cache` (toda resposta de
  IA por hash do conteúdo, com modelo, tokens e custo — nunca só em memória).
- **LLM** (`src/llm/client.ts`): interface substituível + `AnthropicClient`
  (API Anthropic, `claude-haiku-5-5`, chave só por `ANTHROPIC_API_KEY`) +
  `MockClient` (devolve as regras, custo zero). Lotes de até 10, limite
  diário de custo por env (`LLM_DAILY_COST_LIMIT_USD`, padrão US$ 1,00).
  Sem chave ou com falha, segue só com regras (fallback logado).
- **Novos endpoints**: `GET /feed` (um card por cluster, com filtro
  `?category=`) e `GET /clusters/:id` (+ aliases `/api/*`).
- **Avaliação** (`data/eval-60.jsonl`, 60 artigos reais rotulados):
  relevância **100% (60/60)**; categoria **96,7% (58/60)** geral e
  **93,5% (29/31)** entre os relevantes — os mesmos números com regras e
  com mock (o conjunto não tem ambíguos; o mock devolve as regras).
- **Custo estimado: US$ 0,00–0,05 por 1.000 artigos** (só os ambíguos vão ao
  LLM; taxa medida no corpus: 0%; pior caso 100% ambíguos ≈ US$ 0,042).
  Preço verificado na doc oficial da Anthropic em 2026-12-08 (Haiku 5.5:
  US$ 0,10 / MTok entrada + US$ 0,50 / MTok saída).
- **LLM real NÃO validado** (sem `ANTHROPIC_API_KEY` no ambiente).
- **Testes: 98** (vitest), incluindo integração real contra o Postgres
  local (cache em Postgres) e regressão de cursor.
- **Incidente:** a VM reiniciou em 2026-12-08 ~14:01 UTC e o Postgres 16
  instalado via apt sumiu com os dados; o banco foi reconstruído com os
  binários 17.7 de `~/workspace/tools/pg` (re-ingestão: 318 artigos) e o
  caminho de recuperação está em `~/workspace/tools/rebuild-vasco-pg.sh`
  (ver `ETAPA2-VERIFICACAO.md` §9).

## Etapa 3 — App (PWA)

Verificação completa em [`ETAPA3-VERIFICACAO.md`](ETAPA3-VERIFICACAO.md)
(logs da época removidos do repositório na limpeza). App em `app/` (React + Vite + TypeScript,
mobile-first). Resumo:

- **Telas:** Feed (clusters do `GET /feed`, filtro por categoria, scroll
  infinito com o cursor do backend, pull-to-refresh), "Em alta" (top 20
  por relevância — ordenação no app, ver `app/README.md`), Busca
  (`GET /articles?q=` + filtro por fonte), Favoritos (localStorage, com
  retrato do cluster para funcionar offline) e Configurações (tema
  escuro/claro + alertas por tema, só interface — push é Etapa 4).
- **Offline:** último feed em IndexedDB + service worker (Workbox:
  API NetworkFirst 1 dia, imagens CacheFirst 7 dias). Busca e conteúdo
  novo não funcionam offline; offline o app avisa que mostra conteúdo
  salvo.
- **Disclaimer** em todas as telas; sem escudo nem logos de terceiros.
  Só título, trecho curto, miniatura e link original.
- **Correções encontradas no navegador de verdade (via Lighthouse):**
  CORS no backend (`Access-Control-Allow-Origin: *`, API pública só de
  leitura — o `curl` não bloqueia CORS, o navegador sim) e alias
  `GET /categories` (só existia `/api/categories`). Backend: **101
  testes** (98 + 3 novos).
- **Testes do app: 30** (vitest + Testing Library): API, favoritos,
  alertas/tema, filtros, ordenação "Em alta", ClusterCard, App.
- **Performance medida:** JS 241,20 kB (gzip 74,89 kB); CSS 8,10 kB
  (gzip 2,35 kB). Lighthouse (mobile, 4G simulado): Performance 100,
  Acessibilidade 100, Boas práticas 96, SEO 100; FCP 0,9 s, LCP 0,9 s,
  TTI 1,0 s. Boas práticas 96: miniaturas externas bloqueadas pelo proxy
  da VM (ambiental). Sem dispositivo real nem 4G real nesta VM.
- **Rodar o app:** `cd app && npm install && npm run dev` (ou
  `npm run build && npm run preview`); aponta para o backend por
  `VITE_API_URL` (default `http://localhost:3000`). Detalhes em
  [`app/README.md`](app/README.md).

## Etapa 3.5 — Ambiente de teste online (em preparação)

**Nada foi publicado ainda.** Arquivos de deploy prontos na branch
`etapa-3-5-ambiente-de-teste` (`Dockerfile` multi-stage corrigido,
`.dockerignore`, `render.yaml`, `fly.toml`, `app/vercel.json`) e passo a
passo em [`docs/DEPLOY.md`](docs/DEPLOY.md). Antes de qualquer deploy, o
usuário precisa aprovar a hospedagem e o custo — nenhuma conta foi criada,
nenhum cartão foi colocado. O que ainda não foi validado: `docker build` /
`docker compose up` (sem Docker nesta VM), nenhum deploy real, LLM real
(sem `ANTHROPIC_API_KEY`), Lighthouse contra URL publicada, 4G real. Preparação registrada em
`ETAPA3-5-PREPARACAO.md` (logs da época removidos do repositório na limpeza).

**Backend (Etapa 3.5):** `POST /ingest` (alias `/api/ingest`) dispara uma
rodada de ingestão, autenticada por token (`INGEST_TOKEN`, via
`Authorization: Bearer <token>` ou `X-Ingest-Token`; sem token → 401, sem
`INGEST_TOKEN` configurado → 503). Não há worker no `render.yaml` (não
existe worker gratuito no Render): em produção a ingestão é via agendador
externo chamando `POST /ingest` a cada 10 min. Ao fim de cada rodada, a
retenção remove artigos com `published_at` mais antigo que
`DATA_RETENTION_DAYS` (padrão 30; `DELETE` direto, sem arquivo — ver
`src/ingest/retention.ts` e `npm run retention`). Detalhes em
[`docs/DEPLOY.md`](docs/DEPLOY.md).

## Etapa 3.7 — Vídeos (backend)

- **Canais** em `config/youtube.channels.json` (4, enviados por Marlon e
  verificados — ver o arquivo): Canal do Pedrosa, Vasco TV (oficial),
  Fanático Vascaíno e Mario Coelho Vasco.
- **Coleta** pelo RSS público de cada canal
  (`feeds/videos.xml?channel_id=`, no máximo 15 vídeos por feed), na
  mesma rodada de ingestão de 10 min (mesmo lock/lease). Dedupe por
  `video_id`. Links `/shorts/<id>` viram URL de watch. **Atenção:**
  o robots.txt do YouTube traz `Disallow: /feeds/videos.xml` — a
  coleta da 3.7 não passa pelo check genérico de robots (o feed é o
  mecanismo oficial de assinatura do canal); o motivo está documentado
  em `docs/DECISOES.md` (Etapa 3.7).
- **Dados** (`db/migrations/006_videos.sql`): tabelas `videos` (id do
  vídeo, canal, título, descrição curta ≤280, miniatura só como URL,
  duração, data, ao-vivo, embed permitido, link original),
  `video_scores` (relevância 0–100 + categorias + resumo, espelhando
  `article_scores`) e `youtube_api_quota` (uso diário da API).
- **Relevância**: o mesmo classificador das notícias (só regras;
  vídeos ambíguos ficam com o score das regras, sinal `sem_llm`).
  Corte do feed: o mesmo `feed_cutoff` (50) — abaixo do corte o vídeo
  some da lista, mas não é apagado. Retenção de 30 dias, como artigos.
- **Enriquecimento** via YouTube Data API `videos.list` (duração,
  ao-vivo, embed): 1 unidade por chamada, até 50 vídeos por chamada.
  NUNCA `search.list` (100 unidades). Sem `YOUTUBE_API_KEY`, zero
  chamadas e os 3 campos ficam `null`. Teto diário em
  `config/youtube.json` (padrão 10.000 unidades/dia, override por env
  `YOUTUBE_DAILY_QUOTA_LIMIT_UNITS`); uso esperado com 4 canais:
  1–10 unidades/dia.
- **API**: `GET /videos` (filtros `channel`, `category`, `live=true|false`,
  paginação por cursor) e `GET /videos/:id` (UUID interno ou `video_id`
  do YouTube). Resposta com `embed_url` oficial; o player é sempre o
  do YouTube — nunca baixamos nem hospedamos vídeos. A aba "Vídeos" no
  app é escopo do front.
- **Nunca** baixar, cortar ou hospedar vídeos; nunca baixar/proxyar
  miniaturas — só a URL como texto. Sempre nome do canal + link original.

## Política Editorial e FAQ

- **Documentos**: `docs/POLITICA-EDITORIAL.md` (política editorial e de
  republicação, aprovada por Marlon em 2026-12-09) e `docs/FAQ.md`
  (texto final das 5 perguntas e respostas da seção FAQ do site — a
  página no app é escopo do front).
- **Identificação da fonte**: toda resposta pública traz
  `source: { slug, name }` por artigo/vídeo, mais o link original.
  O app exibe a fonte em cada card e o "Ler na fonte original".
- **Retirada imediata** (`db/migrations/007_politica_editorial.sql`,
  tabela `content_takedowns`): uma retirada ativa esconde o conteúdo
  do feed, dos clusters, da busca, do detalhe e dos vídeos, invalida o
  cache das listas e trava a reimportação dele (`skippedTakedown` no
  resumo da rodada). Registro em `POST /admin/takedowns` (com
  `INGEST_TOKEN`), auditoria em `GET /admin/takedowns`, revogação em
  `POST /admin/takedowns/:id/revoke` (o registro continua existindo).
  A contagem de retiradas ativas está em `GET /ingestion/status`
  (`takedowns.active`). **Pendência**: o canal de contato para os
  pedidos de retirada ainda não existe — nenhum endereço foi inventado.
- **Republicação integral**: colunas `articles.full_text`,
  `original_author`, `republication_basis` e `republicado_integral`.
  A API serve o texto completo SOMENTE quando `republicado_integral`
  é verdadeiro (com base registrada: `autorizacao_documentada`,
  `licenca` ou `excecao_art46` — exceção legal do art. 46, I, a da
  Lei 9.610/98). O texto completo é coletado automaticamente ao fim
  de cada rodada de ingestão (matérias visíveis sem ele, com check
  de robots.txt; falha graciosa para trecho + link). O registro
  interno do alerta legal, da correção da base e da decisão de
  Marlon está em `docs/DECISOES.md`.

## Arquitetura

```
config/sources.config.json   <- únicas fontes de notícias (nada fixo no código)
config/youtube.channels.json <- canais do YouTube da Etapa 3.7 (4 verificados)
config/youtube.json          <- teto diário de cota da YouTube Data API (Etapa 3.7)
config/relevance.json        <- pesos, cortes e sinais de relevância (Etapa 2)
config/categories.json       <- palavras-chave de categoria (Etapa 2)
config/clustering.json       <- limiares e janela de cluster (Etapa 2)
config/llm.json              <- modelo, lote, limite diário, preços (Etapa 2)
src/config.ts                <- env + JSON de fontes
src/db.ts                    <- pg Pool
src/robots.ts                <- robots.txt (cache 24h)
src/cache.ts                 <- Redis ou memória
src/ingest/rss.ts            <- fetch + parse + normalização
src/ingest/dedup.ts          <- url_hash + similaridade de título
src/ingest/youtube.ts        <- YouTube Data API v3 (caminho antigo: vídeos como artigos)
src/ingest/youtube-channels.ts <- loader de config/youtube.channels.json (Etapa 3.7)
src/ingest/youtube-rss.ts    <- coleta de vídeos por RSS do canal (Etapa 3.7)
src/ingest/youtube-api.ts    <- enriquecimento videos.list + cota diária (Etapa 3.7)
src/ingest/run.ts            <- rodada de ingestão (concorrência 3)
src/intelligence/            <- relevância, categorias, clusters, resumo,
                                cache em Postgres, pipeline (Etapa 2)
                                + vídeos: classificação só-regras (Etapa 3.7)
src/llm/client.ts            <- interface LLM + Anthropic + Mock (Etapa 2)
src/worker.ts                <- agenda a cada 10 min
src/server.ts                <- API Fastify (inclui /feed e /clusters/:id)
src/seed.ts / src/migrate.ts <- seed e migrations
db/migrations/001_init.sql   <- schema
db/migrations/002_intelligence.sql <- article_scores, ai_cache, torcida/outros
test/                        <- vitest + fixtures
```

Decisões detalhadas em [`docs/DECISOES.md`](docs/DECISOES.md).

## Etapa 1.5 — Fechamento da fundação

Verificação completa em [`ETAPA1-5-VERIFICACAO.md`](ETAPA1-5-VERIFICACAO.md)
(logs da época removidos do repositório na limpeza). Resumo: push da branch `etapa-1-fundacao` e PR
aberto no GitHub; **PostgreSQL 16 real validado** (migrate, seed, 2 ingestões
gravando no banco); **prova de dedup: 0 → 316 → 319 artigos** (os +3 são
novos de verdade; 2ª rodada com 348 dup_url e 0 erros); 2 correções — C1
(corrida de dedup entre os feeds ESPN, `23505` → `dup_url`) e C2 (excerpt
literal `"null"` da ESPN vira `''`); testes **42/42**. Ressalva:
**`docker compose up` não foi validado** (sem Docker na VM de verificação);
o banco foi validado com Postgres 16 local via apt. A Etapa 2 não começou.

## Como rodar

### Com Docker (recomendado)

```bash
cp .env.example .env   # ajuste YOUTUBE_API_KEY se tiver
docker compose up --build
# API em http://localhost:3000
```

O serviço `app` roda `migrate + seed + server`; o `worker` ingere a cada
10 min.

### Sem Docker (desenvolvimento local)

Pré-requisitos: Node 20+, PostgreSQL 16, Redis 7 (opcional).

```bash
cp .env.example .env
npm install
npm run migrate
npm run seed
npm run dev          # API em http://localhost:3000
npm run worker       # em outro terminal: ingestão a cada 10 min
```

Sem Redis, a API usa cache em memória automaticamente.

### Verificação sem banco (dry-run)

```bash
npm run ingest:dry-run
# busca os feeds reais, normaliza, dedupa em memória e grava
# data/sample-articles.json (título, fonte, data, link — sem corpo)
```

## Como testar

```bash
npm test        # 101 testes (vitest; 5 de integração usam o Postgres local)
npm run build   # tsc
npm run eval -- --mode mock   # avaliação nos 60 artigos rotulados (regras + mock)
npm run classify -- --llm mock --limit 10   # pipeline com cliente simulado
bash scripts/check-sources.sh   # verifica todos os feeds e o YouTube
```

App (Etapa 3):

```bash
cd app
npm test        # 30 testes (vitest + Testing Library, jsdom)
npm run build   # tsc + vite build (bundle + service worker)
npm run dev     # http://localhost:5173 (precisa do backend no ar)
npm run preview # serve o build em http://localhost:4173
```

Verificar as fontes (antes de ativar uma fonte inativa ou depois de editar
o config) — roda na sua máquina, sem precisar de banco:

```bash
bash scripts/check-sources.sh --help
bash scripts/check-sources.sh --only-active
# com YOUTUBE_API_KEY definida, resolve também os channel_id do YouTube
YOUTUBE_API_KEY=sua-chave bash scripts/check-sources.sh
```

Teste manual da API (com o servidor no ar):

```bash
curl localhost:3000/health
curl localhost:3000/articles?limit=5
curl "localhost:3000/articles?source=vasco-noticias&from=2026-12-01&to=2026-12-31"
curl "localhost:3000/articles?q=vasco"
curl localhost:3000/sources
curl localhost:3000/ingestion/status
curl "localhost:3000/feed?limit=5"
curl "localhost:3000/feed?category=mercado-da-bola"
curl localhost:3000/clusters/<id-do-cluster>
curl "localhost:3000/videos?limit=5"
curl "localhost:3000/videos?channel=vasco-tv"
curl "localhost:3000/videos?live=true"
curl localhost:3000/videos/<video_id-do-youtube>
```

## Endpoints

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Status da API, banco e cache |
| GET | `/articles` | Lista paginada (cursor). Filtros: `source`, `category`, `q`, `from`, `to`, `limit` |
| GET | `/articles/:id` | Detalhe de um artigo |
| GET | `/articles/:id/related` | Artigos do mesmo cluster |
| GET | `/feed` | Um card por cluster (relevância ≥ corte). Filtros: `category`, `limit`, cursor |
| GET | `/clusters/:id` | Detalhe do cluster com todos os artigos |
| GET | `/sources` | Fontes configuradas |
| GET | `/categories` | Categorias |
| GET | `/ingestion/status` | Última coleta por fonte, sucessos/falhas, `last_error` |
| GET | `/videos` | Vídeos dos canais (relevância ≥ corte). Filtros: `channel`, `category`, `live`, `limit`, cursor |
| GET | `/videos/:id` | Detalhe de um vídeo (UUID interno ou `video_id` do YouTube) |
| POST | `/admin/takedowns` | Registra uma retirada (token `INGEST_TOKEN`). Corpo: `content_kind` (`article`/`video`), `url` ou `content_ref`, `requested_by`, `reason?` |
| GET | `/admin/takedowns` | Lista as retiradas (auditoria; token `INGEST_TOKEN`) |
| POST | `/admin/takedowns/:id/revoke` | Revoga uma retirada — nova autorização/fundamento (token `INGEST_TOKEN`) |
| POST | `/bolao/profile` | Cria/atualiza o perfil do Bolão (auth Supabase; corpo: `name`, `phone`, `age_confirmed: true`) |
| GET | `/bolao/me` | Perfil do próprio usuário (auth Supabase) |
| GET | `/bolao/me/history` | Histórico de pontos do usuário (auth Supabase; `limit`) |
| GET | `/bolao/ranking` | Ranking público por edição (`edition_id` obrigatório; `limit`). Sem e-mail/telefone |

As rotas `/api/articles`, `/api/articles/:id`, `/api/sources`,
`/api/categories`, `/api/feed` e `/api/clusters/:id` são aliases das mesmas
rotas. As rotas do Bolão também têm aliases `/api/bolao/*`. Todas as respostas trazem o header `X-Vasco-News-Disclaimer` e só
incluem título, trecho curto, miniatura, fonte, data e link original —
exceto o artigo republicado integralmente, que inclui o texto completo
com origem, autor e base (ver Política Editorial).
Desde a Etapa 3 a API responde CORS (`Access-Control-Allow-Origin: *`,
`GET, OPTIONS`) para o PWA poder consumir a API de outra origem.

## Como adicionar/remover uma fonte

Edite **apenas** `config/sources.config.json` e rode `npm run seed`:

```json
{
  "slug": "nova-fonte",
  "name": "Nova Fonte",
  "type": "rss",
  "feed_url": "https://exemplo.com/feed/",
  "site_url": "https://exemplo.com/",
  "category": "outros",
  "fetch_interval_minutes": 10,
  "active": true
}
```

Regras: **nunca invente uma URL de feed** — só ative (`active: true`) uma
fonte depois de confirmar `HTTP 200 + RSS/Atom` por `curl`. Sem certeza,
mantenha `active: false` com `note: "não verificado: ..."`. Fontes
YouTube precisam de `channel_id` resolvido (via Data API
`channels.list forHandle`) e de `YOUTUBE_API_KEY`.

## Publicação no GitHub

Repositório remoto:
<https://github.com/mfreitasr03-sys/VascoNews> — branch `main`.

O push **foi feito na Etapa 1.5** (ver `ETAPA1-5-VERIFICACAO.md`): branch
`etapa-1-fundacao` no remoto, com PR aberto para a `main` (sem merge).
Para publicar novas mudanças depois de aprovado, o fluxo é via PR a partir
da branch — não há `git push` direto por HTTPS com senha (a conta não
aceita login por senha).

`.gitignore` já cobre `node_modules/`, `dist/`, `.env` e `data/*.json`
(amostras de ingestão não vão para o repo). Nenhum segredo está commitado:
`.env.example` só tem placeholders.

## Riscos e pendências

- **`docker compose up` não foi validado** (sem Docker na VM) — pendência
  herdada da Etapa 1, mantida na Etapa 2. O `docker-compose.yml` (Postgres
  16) está atualizado; o banco foi validado com Postgres local (17.7 após o
  rebuild, ver abaixo).
- **Postgres local agora é 17.7, não 16**: a VM reiniciou em 2026-12-08 e o
  Postgres 16 instalado via apt sumiu com os dados; o banco foi
  reconstruído com os binários 17.7 de `~/workspace/tools/pg` (re-ingestão:
  318 artigos) e o caminho de recuperação está em
  `~/workspace/tools/rebuild-vasco-pg.sh` — ver `ETAPA2-VERIFICACAO.md` §9.
  O data dir continua fora de `~/workspace`, então o banco local segue
  efêmero entre reinícios da VM.
- **LLM real não validado** (sem `ANTHROPIC_API_KEY`): a Etapa 2 foi
  validada com regras + cliente simulado. Para validar a chamada real:
  definir a chave e rodar `npm run classify -- --llm anthropic --limit 20`.
- **6 fontes marcadas `active: false`** (GE Vasco, Lance!, UOL, Gazeta,
  2 canais YouTube): rede da VM bloqueia os domínios ou `channel_id` não
  resolvido — ver lista completa em `ETAPA1-VERIFICACAO.md`.
- **Sem scraping**: só RSS/API nesta etapa (regra do projeto).
- **Timeout RSS**: o padrão subiu de 10s para 20s (`RSS_FETCH_TIMEOUT_MS`)
  porque o proxy de saída da VM é lento; em rede direta 10s bastam.
