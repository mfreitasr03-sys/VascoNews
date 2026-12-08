# ETAPA 1.5 — Fechamento da Fundação (registro real, 2026-12-08)

> **Status: FECHADA com ressalva.** Push + PR feitos (ver §1). Banco real
> validado com PostgreSQL 16 local — o caminho **Docker (`docker compose up`)
> NÃO foi executado** nesta VM porque não há Docker nela (ver §2). A Etapa 2
> NÃO começou; nada de relevância/IA, clustering semântico ou resumo foi
> criado nesta etapa. O arquivo `ETAPA2-ESPECIFICACAO.md` existe no diretório
> local (especificação do usuário, recebida depois), mas **não faz parte
> desta entrega e não foi enviado ao GitHub**.

## 1. Push + PR — FEITO

- Branch remota: `etapa-1-fundacao`, criada a partir da `main`
  (`93402adbdf5b86d00b5dc9fc4101dcd12318a9a8`, só README inicial).
- Push via conector GitHub (MCP `push_files`, conta `mfreitasr03-sys` —
  `gh` CLI não estava logado e a conta não aceita login por senha, então não
  foi tentado `git push` por HTTPS com senha).
  - 1º push (Etapa 1, 31 arquivos): commit remoto
    `449fc12cf59cf476f93c8714bb98a1439d1408d2` (2026-12-08 13:05:41Z).
  - 2º push (correções C1/C2 + `scripts/check-sources.sh` +
    `ETAPA1-5-VERIFICACAO.md` + logs): ver §6.
  - README remoto inicial (`# VascoNews`, 11 bytes) foi substituído pelo
    README do projeto — substituição intencional, pois o push da Etapa 1 é
    o conteúdo do repositório.
- Pull Request: **#1 — https://github.com/mfreitasr03-sys/VascoNews/pull/1**
  (título: "Etapa 1 + 1.5: fundação do Vasco News (schema, ingestão, API,
  worker)", base `main`, head `etapa-1-fundacao` @ `881955dd`, estado open,
  não mergeado, `mergeable_state: clean`, 49 arquivos, +6369/−1, 2 commits,
  verificado por leitura do PR em 2026-12-08). Descrição com o que foi feito,
  como testar e riscos. **Não feito merge.**
- Registro de sync: `~/workspace/projects/vasco-news.muse-github-snapshot-sync.json`
  (fora do diretório do projeto, por desenho do conector).

## 2. Docker / banco real — Postgres 16 local (Docker ausente)

**`docker compose up --build` NÃO foi executado.** Verificado em
2026-12-08 ~10:03 e novamente nesta etapa: `docker: command not found`
(`docker`, `docker compose`, `docker ps` ausentes); `podman`, `nerdctl`,
`psql`, `postgres`, `pg_ctl`, `initdb` também ausentes; `~/workspace/pglocal`
vazio; `apt list --installed | grep -i postgres` vazio.

Caminho real executado (logs em `ETAPA1-5-LOGS/`):
- `apt-get update` (1ª tentativa) travou no espelho `mirror.cogentco.com`
  (Ign/retry lento atrás do proxy) → espelho removido de
  `/etc/apt/sources.list.d/ubuntu.sources` (backup em
  `/root/ubuntu.sources.bak-cogentco`) → 2ª tentativa só com
  `azure.archive.ubuntu.com`: OK em ~9s (`apt-update2.log`).
- `apt-get install -y postgresql-16 postgresql-contrib-16`: exit 0, 44,3 MB
  (`apt-install-postgres.log`). Start automático negado por policy-rc.d
  (`invoke-rc.d: policy-rc.d denied execution of start`) →
  `pg_ctlcluster 16 main start` → **PostgreSQL 16.16 online, porta 5432**
  (`docker-up.log`).
- Usuário `vasco` / banco `vasco_news` criados; `.env` criado a partir de
  `.env.example` (local, nunca commitado — `.gitignore` cobre `.env`).
- O `docker-compose.yml` **não foi alterado e não foi validado** — segue
  válido em tese para ambiente com Docker; validar `docker compose up` em
  ambiente com Docker continua sendo pendência (ver §7).

### Saídas reais (trechos; logs completos em `ETAPA1-5-LOGS/`)

- `migrate.log`: `npm run migrate` → `{"msg":"migration_applied","file":"001_init.sql"}` — exit 0.
- `seed.log`: `npm run seed` → `seed_ok`, 15 fontes (9 ativas), 6 categorias, 9 tabelas.
- `ingestao-1.log`: `npm run ingest:once` (13:13:25Z) →
  `fetched 351, inserted 316, duplicatesUrl 26, duplicatesTitle 0, clustered 2, errors 1`
  — o erro foi a C1 (abaixo).
- `ingestao-2.log`: `npm run ingest:once` (13:17:42Z) →
  `fetched 351, inserted 3, duplicatesUrl 348, duplicatesTitle 0, clustered 0, errors 0`.
- `endpoints.log`: 4/4 HTTP 200 com dados reais —
  `/health` → `{"status":"ok","db":"ok","cache":"memory"}`;
  `/articles?limit=5` → 5 artigos reais;
  `/sources` → 15 fontes;
  `/ingestion/status` → 15 fontes, 9 ativas `ok`, `last_error: null`.
  (A primeira captura do `/articles` ainda mostrava `excerpt: "null"` —
  era a captura pré-C2; após a correção, `GET /articles?source=espn-futebol&limit=2`
  retorna `excerpt: ''`, verificado ao vivo.)
- `test.log` / `build.log`: **42/42 testes, build OK** (ver §4).

## 3. Correções (detalhes em `ETAPA1-5-LOGS/CORRECOES.md`)

1. **C1 — corrida de dedup abortava a fonte** (`src/ingest/run.ts`).
   Causa: os dois feeds ESPN trazem os mesmos artigos e rodam em paralelo;
   o `ON CONFLICT (url_hash)` arbitra só o índice `url_hash`, e a inserção
   concorrente violou a `UNIQUE(url)` antes do árbitro agir. Erro exato na
   ingestão #1, fonte `espn-futebol`:
   `duplicate key value violates unique constraint "articles_url_key"`.
   Mudança: `INSERT` captura `code === '23505'` e retorna `dup_url`; outros
   erros continuam lançados. Prova: ingestão #2, `espn-futebol` 36/36 dup,
   0 erros. Teste novo: `test/ingest-race.test.ts` (3 testes).
2. **C2 — excerpt literal `"null"`** (`src/ingest/rss.ts`).
   Causa: a ESPN publica `<description><![CDATA[null]]></description>`.
   24 artigos ficaram com excerpt `"null"` (13 espn-futebol + 11 espn-brasil).
   Mudança: texto `null`/`undefined` vira excerpt `''`; dados corrigidos com
   `UPDATE articles SET excerpt = '' WHERE excerpt = 'null'` (24 linhas,
   0 restantes). Teste novo em `test/rss.test.ts`.

Verificações após cada correção: após C1, `npm test` 41/41 + build OK; após
C2, `npm test` 42/42 + build OK.

## 4. Testes — 42/42 passando, build OK

`npm test` (2026-12-08 13:20:14): 6 arquivos, 42 testes (38 da Etapa 1 + 3
de corrida de dedup + 1 de excerpt `null`). `npm run build` (`tsc`): saída 0.

## 5. Dedup — PROVA COM CONTAGEM EM BANCO REAL

Arquivo: `ETAPA1-5-LOGS/dedup-contagens.txt` (comandos SQL + saídas reais).

| Momento | `COUNT(*) FROM articles` |
|---|---|
| Antes da 1ª ingestão | **0** |
| Depois da 1ª ingestão | **316** |
| Depois da 2ª ingestão | **319** |

Os +3 são artigos **genuinamente novos** da `cnn-brasil` publicados entre
as rodadas (listados no arquivo: BK’/internet, Atacama/Elon Musk, Av. Paulista
135 anos). A 2ª rodada registrou **348 dup_url e 0 re-inserções** de URLs já
vistas. Por fonte após a 2ª: cnn-brasil 63, vasco-noticias 50, jogada10 100,
espn-futebol 21, espn-brasil 15, torcedores 20, trivela 20,
metropoles-esportes 20, mundo-da-bola 10, demais 0. Contagem re-verificada
após o fechamento: **319** (`SELECT COUNT(*) FROM articles;`).

## 6. Fontes inativas + YouTube — reavaliação (2026-12-08 ~13:06 UTC)

| Fonte | Status real |
|---|---|
| GE Vasco (`ge.globo.com/futebol/times/vasco/rss2.xml`) | Bloqueada: proxy de saída da VM responde **403 no CONNECT** (`curl: (56) CONNECT tunnel failed, response 403`). Não é bloqueio do portal. |
| Lance! Vasco (`lance.com.br/vasco/rss.xml`) | Idem: **403 no CONNECT**, HTTP 000 em ~0,06s. |
| UOL Esporte (`uol.com.br/esporte/ultimas/index.xml`) | Idem: **403 no CONNECT**, HTTP 000. |
| Gazeta Esportiva (`gazetaesportiva.com/feed/`) | Idem: **403 no CONNECT**, HTTP 000. |
| YouTube @vasco / @VascoTV | **channel_id não resolvido.** Sem `YOUTUBE_API_KEY` nesta VM (não há `.env`, nem chave no ambiente), a API `channels.list forHandle` não pode ser chamada. Tentativa pública leve: `youtube.com/@vasco` → HTTP 404 via curl; `youtube.com/@VascoTV` → HTTP 200 — nenhum dos dois confirma channel_id, então ambos seguem inativos e não verificados. Chamada à Data API sem chave retornou vazia (sem chave não há como resolver). |

**Script `scripts/check-sources.sh`** (novo nesta etapa): verifica cada feed
(HTTP + RSS/Atom válido + nº de itens) e resolve channel_id via API quando
houver `YOUTUBE_API_KEY`. Uso: `bash scripts/check-sources.sh [--help]
[--timeout N] [--only-active]`. Testado de verdade:
- 1ª rodada: 6 feeds marcados FALHA por bug do próprio script (curl sem `-L`
  não seguia redirects 301/308/302) — corrigido com `-L` (e corrigida a ajuda,
  que vazava uma linha `set -u`).
- 2ª rodada (13:07:12 UTC, log em `ETAPA1-5-LOGS/check-sources.log`):
  **9/9 fontes ativas OK, exit 0** — vasco-noticias 50, espn-futebol 35,
  espn-brasil 35, torcedores 20, jogada10 100, trivela 20,
  metropoles-esportes 20, mundo-da-bola 10, cnn-brasil 60 itens.
- Para ativar GE/Lance!/UOL/Gazeta, rode o script fora da VM (ou em rede
  sem o proxy) e mude `active` para `true` só nas que retornarem OK.

## 7. Riscos e pendências

1. **Caminho Docker não validado** — `docker compose up --build` não rodou
   em lugar nenhum; o compose segue não testado. Primeira coisa a validar
   em ambiente com Docker.
2. **GE/Lance!/UOL/Gazeta inativas** — dependem de verificação fora da VM
   (script pronto, §6).
3. **YouTube sem chave real** — `channel_id` não resolvido, caminho com
   chave nunca executado; skip gracioso mantido.
4. **Redis não instalado** — API usa fallback em memória por desenho
   (`/health` retorna `"cache":"memory"`); não é defeito.
5. **Feeds gerais trazem notícias de todos os times** — relevância Vasco é
   Etapa 2 (não iniciada).
6. Servidor deixado no ar nesta VM para verificação
   (`node dist/server.js`, `curl localhost:3000/health` → ok) e Postgres
   16/main online na porta 5432. Para parar o servidor: `kill` no pid
   registrado em `ETAPA1-5-LOGS/server.log` (pid 38063 no fechamento).
7. O `.env` local desta VM (DATABASE_URL do Postgres local) não vai para o
   repo; quem clonar usa `.env.example`.

## 8. O que NÃO foi feito nesta etapa

- Merge do PR (só aberto, para revisão).
- Nenhum código da Etapa 2 (relevância, categorias por IA, clusters
  semânticos, resumo).
- Nenhuma alteração em `config/sources.config.json` além do que já existia.
- Nenhum segredo commitado (`.env` ignorado; verificado no manifesto do push).
