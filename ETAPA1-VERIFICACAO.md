# ETAPA 1 — Verificação (registro real, 2026-12-08)

## Testes automatizados — 38/38 passando

```
Test Files  5 passed (5)
     Tests  38 passed (38)
```

- `test/dedup.test.ts` (8): URL canônica (remove utm/fragmento), `url_hash`
  sha256 estável, normalização de título, Jaccard = 1 para títulos só com
  diferença de acento, < 0,3 para fatos diferentes, `isDuplicateTitle`.
- `test/rss.test.ts` (8): fixture local `rss-sample.xml` — 3 itens válidos,
  1 descartado (sem título), excerpt sem HTML e ≤ 280 chars, imagem de
  `enclosure` e de `media:thumbnail`, URL canônica, `published_at`.
- `test/robots-youtube-cache.test.ts` (7): parser de robots.txt, Allow/
  Disallow por user-agent, normalização de vídeo YouTube, cache em memória
  com TTL.
- `test/config.test.ts` (4): `sources.config.json` válido, 12–15 fontes,
  slugs únicos, RSS ativas com `feed_url` http(s), inativas com nota
  "não verificado".
- `test/server.test.ts` (11): cursor round-trip, `toPublicArticle` nunca
  expõe `raw`, `/health`, `/api/articles`, `/articles` com filtros de fonte
  e data, data inválida → 400, `/ingestion/status`, `/sources`,
  `/api/categories`, `/api/articles/:id` — com pool mockado (sem banco).

Build TypeScript: **OK** (`npm run build`, saída 0, sem erros).

## Ingestão real (dry-run, com rede) — 352 artigos, 0 erros

Comando: `npm run ingest:dry-run` (2026-12-08 ~12:59 -03).
Amostra salva em `data/sample-articles.json` (título, fonte, data, link —
sem corpo completo).

| Fonte | Itens |
|---|---|
| vasco-noticias | 50 |
| espn-futebol | 36 |
| espn-brasil | 36 |
| torcedores | 20 |
| jogada10 | 100 |
| trivela | 20 |
| metropoles-esportes | 20 |
| cnn-brasil | 60 |
| mundo-da-bola | 10 |
| **Total** | **352** |

Primeira rodada (timeout 10s) falhou em 7 fontes por timeout do proxy de
saída da VM; após subir `RSS_FETCH_TIMEOUT_MS` para 20000 (env,
documentado), a segunda rodada trouxe **9/9 fontes, 0 erros**. O timeout é
configurável; em rede direta 10s bastam.

## Verificação de feeds (curl, 2026-12-08)

**Verificados (HTTP 200 + RSS/Atom) — ativos:**

| Feed | Status |
|---|---|
| `https://vasconoticias.com.br/feed/` | 200, 50 itens |
| `https://www.espn.com.br/espn/rss/futebol` | 200, 34 itens (sondagem) |
| `https://www.espn.com.br/espn/rss/news` | 200 |
| `https://www.torcedores.com/feed/` | 200 |
| `https://www.jogada10.com.br/feed/` | 200 |
| `https://www.trivela.com.br/feed/` | 200 |
| `https://www.metropoles.com/esportes/feed/` | 200 |
| `https://www.mundodabola.com.br/feed/` | 200 |
| `https://www.cnnbrasil.com.br/feed/` | 200 |

**Não verificados — `active: false` com nota no config:**

| Fonte | Motivo |
|---|---|
| ge — Vasco (`ge.globo.com/.../rss2.xml`) | Proxy de saída da VM retorna 403 no CONNECT |
| Lance! — Vasco (`lance.com.br/vasco/rss.xml`) | Domínio bloqueado pelo proxy (curl 000) |
| UOL Esporte (`uol.com.br/esporte/ultimas/index.xml`) | Domínio bloqueado pelo proxy (curl 000) |
| Gazeta Esportiva (`gazetaesportiva.com/feed/`) | Domínio bloqueado pelo proxy (curl 000) |
| YouTube @vasco / @VascoTV | `channel_id` não resolvido (exige Data API); página do canal não retornou `channelId` via curl |

**Candidatas avaliadas e NÃO incluídas no config:**

| Candidata | Motivo |
|---|---|
| Netvasco (`/rss.xml`, `/feed/`) | 404 nas duas URLs em 2026-12-08 |
| Futebol Interior (`/feed/`) | HTTP 200 mas corpo vazio (0 itens) |
| Terra, Goal, OneFootball, SuperEsportes | 404 nos caminhos testados |
| ogol.com.br | 403 |
| Placar, R7, Band | Domínio bloqueado pelo proxy (curl 000) |
| CNN Esporte (`/esporte/feed/`) | 404 (só o `/feed/` geral funciona) |

Nenhuma URL de feed foi inventada: todas as ativas foram confirmadas por
fetch; as demais estão inativas com o motivo registrado.

## NÃO verificado (limitação honesta)

- **PostgreSQL local indisponível na VM**: sem Docker; `apt-get update`
  extremamente lento atrás do proxy de saída (ainda sem concluir no
  fechamento) e o pacote `postgresql-16` não foi localizado nas listas
  desatualizadas. Consequência: **`npm run migrate`, `npm run seed`,
  `npm run ingest:once` (com banco) e o servidor contra banco real NÃO
  foram executados de ponta a ponta.** O caminho de escrita em banco foi
  validado por revisão de código + testes (a API foi testada com pool
  mockado) e a ingestão foi validada em dry-run real. O caminho
  Docker (`docker compose up`) é o recomendado para a primeira execução
  com banco — e deve ser validado antes de considerar a Etapa 1
  100% fechada em ambiente com Docker.
- **Redis**: idem — não instalado localmente; o fallback em memória foi
  testado (2 testes) e é o comportamento padrão sem `REDIS_URL`.
- **YouTube**: sem `YOUTUBE_API_KEY` nesta VM — o skip gracioso foi
  validado por código (o ingestor retorna `skipped, sem chave`), mas o
  caminho com chave real ainda não foi executado.
- **robots.txt**: checagem implementada e testada unitariamente; o
  `robots_disallow` real de um feed ainda não ocorreu (nenhuma das 9
  fontes ativas bloqueia o feed).

## Riscos e pendências

1. Validar `docker compose up` + `migrate` + `seed` + ingestão com banco
   em ambiente com Docker (pendência nº 1 desta etapa).
2. Ativar GE/Lance!/UOL/Gazeta após verificar os feeds fora da VM
   (ou confirmar as URLs por outra rede).
3. Resolver `channel_id` dos canais YouTube e testar com chave real.
4. Feeds gerais (ESPN, CNN, etc.) trazem notícias de todos os times —
   relevância Vasco é Etapa 2.
5. Timeout RSS de 20s é adequado para a VM; revisar para 10s em produção.
