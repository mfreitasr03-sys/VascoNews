# Etapa 1.5 — Correções (registro real, 2026-12-08)

Ambiente: Ubuntu 24.04, Node 24.22.1, PostgreSQL 16.16 local (instalado via
apt — ver `docker-up.log` e `apt-install-postgres.log`). Docker indisponível
nesta VM (`docker: command not found`); o caminho Docker **não** foi validado
— o equivalente local (Postgres via apt) foi usado.

## C1 — Corrida de dedup abortava a fonte (erro real na ingestão #1)

- **Arquivo:** `src/ingest/run.ts` (`storeArticle`, agora exportada)
- **Causa:** os dois feeds da ESPN trazem os mesmos artigos e rodam em
  paralelo (concorrência 3, mesmo lote). O `INSERT ... ON CONFLICT (url_hash)
  DO NOTHING` arbitra só o índice `url_hash`; a inserção concorrente do
  mesmo link violou a `UNIQUE(url)` (`articles_url_key`) antes do árbitro
  agir. Erro exato (ingestão #1, fonte `espn-futebol`):
  `duplicate key value violates unique constraint "articles_url_key"`.
  A exceção abortava o loop da fonte (36 buscados, 21 inseridos, 6 dup_url,
  9 itens não tentados — depois inseridos pela `espn-brasil`, sem perda
  desta vez) e marcava a fonte com `last_error` no `/ingestion/status`.
- **O que mudou:** o `INSERT` em `articles` agora captura `code === '23505'`
  (unique_violation) e retorna `{ status: 'dup_url' }`; qualquer outro erro
  continua sendo lançado. Sem mudança de schema nem de semântica de dedup.
- **Prova:** ingestão #2 após a correção — `espn-futebol`: 36 buscados,
  36 dup_url, **0 erros**; rodada total: 351 buscados, 3 inseridos (novos),
  348 dup_url, 0 erros. Ver `ingestao-2.log`.
- **Teste novo:** `test/ingest-race.test.ts` (3 testes: 23505 vira dup_url,
  rowCount 0 continua dup_url, outro erro continua lançado).

## C2 — Excerpt literal "null" da ESPN (defeito de qualidade de dados)

- **Arquivo:** `src/ingest/rss.ts` (`normalizeRssItem`)
- **Causa:** o feed da ESPN publica literalmente
  `<description><![CDATA[null]]></description>` quando o item não tem
  resumo. O normalizador guardava a string `"null"` como excerpt.
  Verificado no XML real do feed (`/tmp/espn.xml`, 2026-12-08) e no banco:
  24 artigos com `excerpt = 'null'` (13 `espn-futebol` + 11 `espn-brasil`).
- **O que mudou:** descrição com texto `null`/`undefined` (qualquer caixa,
  com espaços) passa a ser tratada como ausência de resumo (`excerpt = ''`).
- **Dados já gravados:** `UPDATE articles SET excerpt = '' WHERE excerpt =
  'null'` — 24 linhas corrigidas, 0 restantes. Não foi inventado nenhum
  dado: o trecho era inexistente no feed.
- **Prova:** `GET /articles?source=espn-futebol&limit=2` após a correção
  retorna `excerpt: ''`. Ver `endpoints.log` (primeira captura) e a
  re-verificação após o restart do servidor.
- **Teste novo:** `test/rss.test.ts` — `descricao literal "null"/"undefined"
  do feed vira excerpt vazio`.

## Verificações após cada correção

- Após C1: `npm test` → **41/41** (38 + 3 novos), `npm run build` → OK.
  Ver `test.log` (sobrescrito pela rodada seguinte) e `build.log`.
- Após C2: `npm test` → **42/42** (41 + 1 novo), `npm run build` → OK.
  Ver `test.log` e `build.log` (estado final).

## Não foi correção (decisão de não mexer)

- `docker-compose.yml` e `Dockerfile`: não alterados — o caminho Docker não
  foi executado por falta do Docker na VM; o Postgres local via apt é o
  equivalente executado. O compose continua válido para ambiente com Docker.
- `config/sources.config.json` e `scripts/check-sources.sh`: não tocados
  (outro agente).
- Redis: não instalado; a API usa o fallback em memória por desenho
  (`/health` retorna `"cache":"memory"`). Não é defeito.
- `.env`: criado a partir de `.env.example` (DATABASE_URL local, sem
  `YOUTUBE_API_KEY` — skip gracioso, como previsto).

## Prova de dedup — FEITA (banco real)

Ver `dedup-contagens.txt`: antes da 1ª ingestão **0** → depois da 1ª **316**
→ depois da 2ª **319**. Os +3 são artigos genuinamente novos da
`cnn-brasil` que entraram na janela do feed entre as rodadas (títulos e
links listados no arquivo); a 2ª rodada registrou **348 dup_url e 0
re-inserções** de URLs já vistas.
