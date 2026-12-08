# Vasco News — Etapa 1: Fundação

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
- **Ingestão RSS** de 9 fontes verificadas (ver `config/sources.config.json`),
  com checagem de `robots.txt` (cache 24h), normalização, dedup por hash da
  URL + similaridade de título (Jaccard, threshold 0,85, janela 48h) e vínculo
  básico de cluster.
- **Ingestão YouTube** via Data API v3 (canais configuráveis; sem
  `YOUTUBE_API_KEY` o ingestor apenas loga `skipped` e não quebra).
- **Worker agendado** a cada 10 min (`node-cron`, sem depender de cron do SO),
  com limite de 3 fontes em paralelo e registro de falhas por fonte
  (`sources.last_error`).
- **API Fastify** com contrato mínimo: `GET /health`, `GET /articles`,
  `GET /sources`, `GET /ingestion/status` (+ aliases `/api/*` e detalhe por
  id, busca `q` em português e relacionados por cluster).
- **Cache**: Redis quando disponível, com fallback automático para memória.
- **Testes**: 38 testes automatizados (vitest), sem depender de rede externa.
- **Infra**: `docker-compose.yml` (Postgres 16, Redis 7, app, worker) e
  `Dockerfile`.

## Arquitetura

```
config/sources.config.json   <- únicas fontes (nada fixo no código)
src/config.ts                <- env + JSON de fontes
src/db.ts                    <- pg Pool
src/robots.ts                <- robots.txt (cache 24h)
src/cache.ts                 <- Redis ou memória
src/ingest/rss.ts            <- fetch + parse + normalização
src/ingest/dedup.ts          <- url_hash + similaridade de título
src/ingest/youtube.ts        <- YouTube Data API v3
src/ingest/run.ts            <- rodada de ingestão (concorrência 3)
src/worker.ts                <- agenda a cada 10 min
src/server.ts                <- API Fastify
src/seed.ts / src/migrate.ts <- seed e migrations
db/migrations/001_init.sql   <- schema
test/                        <- vitest + fixtures
```

Decisões detalhadas em [`docs/DECISOES.md`](docs/DECISOES.md).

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
npm test        # 38 testes (vitest, sem rede externa)
npm run build   # tsc
```

Teste manual da API (com o servidor no ar):

```bash
curl localhost:3000/health
curl localhost:3000/articles?limit=5
curl "localhost:3000/articles?source=vasco-noticias&from=2026-12-01&to=2026-12-31"
curl "localhost:3000/articles?q=vasco"
curl localhost:3000/sources
curl localhost:3000/ingestion/status
```

## Endpoints

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Status da API, banco e cache |
| GET | `/articles` | Lista paginada (cursor). Filtros: `source`, `category`, `q`, `from`, `to`, `limit` |
| GET | `/articles/:id` | Detalhe de um artigo |
| GET | `/articles/:id/related` | Artigos do mesmo cluster |
| GET | `/sources` | Fontes configuradas |
| GET | `/categories` | Categorias |
| GET | `/ingestion/status` | Última coleta por fonte, sucessos/falhas, `last_error` |

As rotas `/api/articles`, `/api/articles/:id`, `/api/sources` e
`/api/categories` são aliases das mesmas rotas. Todas as respostas trazem o
header `X-Vasco-News-Disclaimer` e só incluem título, trecho curto,
miniatura, fonte, data e link original.

## Como adicionar/remover uma fonte

Edite **apenas** `config/sources.config.json` e rode `npm run seed`:

```json
{
  "slug": "nova-fonte",
  "name": "Nova Fonte",
  "type": "rss",
  "feed_url": "https://exemplo.com/feed/",
  "site_url": "https://exemplo.com/",
  "category": "geral",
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

Repositório remoto (criado pelo usuário, ainda só com README):
<https://github.com/mfreitasr03-sys/VascoNews> — branch `main`.

O push **não** foi feito nesta etapa; acontece depois, com aprovação do
usuário. Para publicar quando aprovado:

```bash
cd ~/workspace/projects/vasco-news
git init -b main
git add .
git commit -m "Etapa 1: fundação (schema, ingestão RSS/YouTube, API, worker)"
git remote add origin https://github.com/mfreitasr03-sys/VascoNews.git
git pull origin main --allow-unrelated-histories   # traz o README inicial
git push -u origin main
```

`.gitignore` já cobre `node_modules/`, `dist/`, `.env` e `data/*.json`
(amostras de ingestão não vão para o repo). Nenhum segredo está commitado:
`.env.example` só tem placeholders.

## Riscos e pendências

- **6 fontes marcadas `active: false`** (GE Vasco, Lance!, UOL, Gazeta,
  2 canais YouTube): rede da VM bloqueia os domínios ou `channel_id` não
  resolvido — ver lista completa em `ETAPA1-VERIFICACAO.md`.
- **Sem scraping**: só RSS/API nesta etapa (regra do projeto).
- **Postgres local indisponível na VM** (sem Docker; `apt install
  postgresql-16` em andamento sem concluir até o fechamento): migration e
  escrita em banco ainda **não** foram executadas de ponta a ponta — ver
  `ETAPA1-VERIFICACAO.md`. A ingestão foi validada em dry-run real (352
  artigos de 9 feeds) e a API foi validada com pool mockado nos testes.
- **Relevância Vasco**: os feeds gerais (ESPN, CNN, etc.) trazem notícias de
  todos os times; a classificação de relevância é da **Etapa 2**.
- **Clustering completo** e resumo por IA ficam para a **Etapa 2**.
- **Timeout RSS**: o padrão subiu de 10s para 20s (`RSS_FETCH_TIMEOUT_MS`)
  porque o proxy de saída da VM é lento; em rede direta 10s bastam.
