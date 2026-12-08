# ETAPA 3 — App (PWA): verificação

Branch: `etapa-3-app` (a partir de `5009ba252f70001a346cfc60287051787e43e928`,
merge do PR #2). Data: 2026-12-08. Logs crus em `ETAPA3-LOGS/`.

## 1. Ponto de partida (verificado)

- `git ls-remote https://github.com/mfreitasr03-sys/VascoNews.git` →
  `main = 5009ba25`, `etapa-2-inteligencia = 91e88555`,
  `etapa-1-fundacao = 7a028b2b` — idêntico ao ponto de partida informado.
  Branch remota `etapa-3-app` **não existia** (confirmado no mesmo
  `ls-remote`).
- Arquivos de partida confirmados na main 5009ba25: `README.md`,
  `db/migrations/001_init.sql` e `002_intelligence.sql`,
  `config/sources.config.json`, `config/relevance.json`,
  `config/categories.json`, `src/server.ts` (endpoints `GET /health`,
  `/articles`, `/sources`, `/ingestion/status`, `/feed`, `/clusters/:id`),
  `src/intelligence/`, `src/llm/`, `package.json`.
- **Estado sujo local:** a branch local `etapa-2-inteligencia` tinha o
  trabalho da Etapa 2 não commitado (o push foi via snapshot GitHub).
  Para não partir do estado sujo, o conteúdo foi guardado num stash
  (`etapa-2-local-dirty-antes-etapa-3`) e o stash foi descartado após
  confirmar que a main 5009ba25 já contém todos os arquivos da Etapa 2
  (`git ls-tree -r 5009ba25` — `ETAPA2-VERIFICACAO.md`,
  `002_intelligence.sql`, `src/intelligence/relevance.ts`,
  `src/llm/client.ts`, 86 arquivos). Branch `etapa-3-app` criada a partir
  de `5009ba25` com árvore limpa.
- **Backend caído na largada:** `curl localhost:3000/health` vazio
  (exit 7), como previsto pelo coordenador — o Postgres da Etapa 2
  (data dir `/var/lib/postgresql/vasco-pgdata`) sumiu no restart da VM.
  Ver §2.

## 2. Recuperação da infra (Postgres + re-ingestão)

- O Postgres 17.7 em `/var/lib/postgresql/17-pgdata-54322` (outro projeto)
  estava no ar; o do Vasco não existia mais.
- `bash ~/workspace/tools/rebuild-vasco-pg.sh` → recriou o servidor na
  porta 5432, role `vasco` + banco `vasco_news` (`ETAPA3-LOGS/migrate.log`
  registra o `seed_ok`).
- `npm run migrate && npm run seed && npm run ingest:once && npm run classify`
  (`ETAPA3-LOGS/rebuild.done` = `REBUILD-OK`):
  - ingestão: 340 buscados, **310 inseridos**, 30 `dup_url`, 0 erros
    (`ETAPA3-LOGS/ingest.log`).
  - classificação: 310 classificados, **0 ambíguos**, 0 chamadas LLM,
    gasto US$ 0,00, `llm_sem_chave` (sem `ANTHROPIC_API_KEY` — segue só
    com regras); clusters: 290, 15 multi (`ETAPA3-LOGS/classify.log`).
- O banco local continua efêmero (data dir fora de `~/workspace`); o
  caminho de recuperação documentado é a re-ingestão.

## 3. O que foi implementado

App em `app/` (React 19 + Vite 8 + TypeScript, 1.967 linhas em `src/`),
mobile-first, sem framework pesado. Escolha documentada: `app/`, não
`frontend/`; o backend em `src/` não foi reimplementado.

### 3.1 Telas (`src/pages/`, `src/App.tsx`)

- **Feed** (`FeedPage.tsx`): clusters do `GET /feed`, cronológico, filtro
  por categoria (chips, via `GET /categories` com fallback para a
  taxonomia fixa), scroll infinito com o cursor do backend
  (`IntersectionObserver`, margem 600 px), pull-to-refresh por toque
  (puxar > 80 px com o feed no topo), skeleton loading, banner offline.
- **Em alta** (`TrendingPage.tsx`): top 20 por relevância. O backend
  ordena o `/feed` por data (não há sort por relevância na API da Etapa
  2), então a ordenação é no app sobre os clusters recentes (até 100, em
  2 páginas de 50), relevância desc, desempate mais recente. Documentado
  em `app/README.md` e `docs/DECISOES.md`: é um ranking dos recentes,
  não global do banco.
- **Busca** (`SearchPage.tsx`): `GET /articles?q=` (full-text em
  português no Postgres) com debounce de 400 ms + filtro por fonte
  (`GET /sources`, só ativas) + scroll infinito. Busca artigos, não
  clusters — o backend não tem busca por cluster.
- **Favoritos** (`FavoritesPage.tsx` + `src/lib/storage.ts`):
  localStorage com retrato do cluster (título, resumo, fonte, link,
  relevância) para funcionar offline. Preparação para sincronizar com a
  tabela `favorites` do backend (001) quando houver auth — o `id` do
  cluster já é a chave; **nenhuma migration nova foi necessária**.
- **Configurações** (`SettingsPage.tsx`): tema escuro (padrão) + claro
  (persistido) e alertas por tema (`jogo`, `mercado-da-bola`, `base`,
  `saf`, `bastidores`), opt-in (tudo desligado). Só interface +
  persistência local; **push é Etapa 4** — ligar um tema não dispara
  nenhuma notificação hoje.
- **Detalhe do cluster** (`ClusterDetail.tsx`): resumo + todos os artigos
  do fato (`GET /clusters/:id`), cada um com "Ler na fonte original".

### 3.2 Cards e regras de conteúdo

- `ClusterCard`: título, resumo (máx. 2 linhas, line-clamp), relevância,
  categoria, fonte principal + demais fontes (`+ N fontes`), data
  relativa em pt-BR, miniatura com `loading="lazy"` (escondida se
  falhar), link "Ler na fonte original" (sempre, `target="_blank"`).
- `Disclaimer` visível em todas as telas: "Projeto independente, sem
  vínculo oficial com o Club de Regatas Vasco da Gama…". Sem escudo nem
  logos de terceiros (ícone é um monograma "VN" + glifo de notícia).
- Só título/trecho curto/miniatura + link original; nunca texto completo.

### 3.3 API (`src/api.ts`, `src/types.ts`)

- Base por env `VITE_API_URL`, default documentado
  `http://localhost:3000` (dev local). Timeout de 15 s, `ApiError` com
  status (0 = sem rede/timeout). Nenhum valor fixo no código além do
  default local.

### 3.4 Offline (`src/lib/offline.ts`, `vite.config.ts`)

- Service worker via `vite-plugin-pwa` (Workbox, `generateSW`):
  precache do app shell (6 entradas, 244,53 KiB); API NetworkFirst
  (1 dia), imagens CacheFirst (7 dias).
- IndexedDB (`vasco-news-db`, store `feed`): último feed (até 100
  clusters) para renderizar quando nem rede nem cache do SW respondem.
- **O que fica offline:** feed já visto + imagens já baixadas +
  favoritos/preferências (localStorage). **O que não fica:** busca,
  detalhe de cluster nunca aberto, conteúdo novo. Offline o app avisa
  que mostra conteúdo salvo — nunca como se fosse atualizado.

### 3.5 Acessibilidade e tema (`src/styles.css`)

- Alvos de toque ≥ 44 px, `aria-pressed`/`role="switch"`/`aria-current`,
  `role="status"`/`role="alert"`, `prefers-reduced-motion` desliga o
  shimmer. Temas escuro (padrão) e claro via `data-theme` no `<html>`.
- Dois acentos: `--accent` (texto/link) e `--accent-solid` (botão com
  texto branco, `#0369a1` ≈ 5,9:1) — ver §7.

### 3.6 Backend — mudanças mínimas nesta etapa (`src/server.ts`)

Duas correções encontradas pelo teste com navegador de verdade (§7);
nada de reimplementação, nenhum schema novo:

1. **CORS** (hook `onRequest`): `Access-Control-Allow-Origin: *`,
   `Access-Control-Allow-Methods: GET, OPTIONS`,
   `Access-Control-Allow-Headers: Accept, Content-Type`, preflight
   OPTIONS → 204. API pública só de leitura; rever se houver
   escrita/auth.
2. **Alias `GET /categories`** (só existia `/api/categories`, embora o
   README documentasse `GET /categories` e as demais rotas tivessem os
   dois formatos).

Também: `vitest.config.ts` na raiz escopa o vitest do backend a `test/`
(sem ele, `npm test` varreria `app/src/test` e falharia sem jsdom — ver
§7 item 5).

## 4. Testes automatizados

### 4.1 Frontend (`app/`, `npm test` — log `ETAPA3-LOGS/app-test-final2.log`)

- **30/30 em 7 arquivos**: `api.test.ts` (7: URL base default,
  montagem de URLs, parse do feed, ApiError 400 e sem rede),
  `favorites.test.ts` (5), `alerts-theme.test.ts` (4: opt-in, persistência,
  tema padrão escuro), `format.test.ts` (3), `trending.test.ts` (3:
  ordenação + desempate + imutabilidade), `ClusterCard.test.tsx` (5:
  título/resumo/relevância/categoria/fontes, link original com href
  correto, lazy loading, favorito, abrir detalhe), `App.test.tsx` (3:
  disclaimer + 5 abas, navegação, tema padrão escuro).
- Setup: `src/test/setup.ts` (jest-dom + stub de `IntersectionObserver`,
  ausente no jsdom).

### 4.2 Backend (raiz, `npm test` — log `ETAPA3-LOGS/backend-test-final.log`)

- **101/101 em 12 arquivos** (98 da Etapa 2 + 3 novos: alias
  `GET /categories`, CORS em GET, CORS preflight OPTIONS). `npm run build`
  (tsc) OK. Nada quebrou: os 98 originais continuam verdes.

## 5. Performance — medido (nada inventado)

Build de produção (`ETAPA3-LOGS/app-build-final2.log`):

- JS: `dist/assets/index-BZqkOrjP.js` — **241,20 kB (gzip 74,89 kB)**.
- CSS: `dist/assets/index-mMvaYHg3.css` — **8,10 kB (gzip 2,35 kB)**.
- `dist/` total: **275.774 bytes**. Precache do SW: 6 entradas, 244,53 KiB.
- Orçamento documentado em `app/README.md`: JS < 250 kB (gzip < 100 kB),
  CSS < 10 kB (gzip < 5 kB), primeiro conteúdo < 1 s em 4G — cumprido no
  que é mensurável localmente.

Tempos locais por `curl` (rede local — **não** é 4G real):

| Recurso | Tempo total | Tamanho |
|---|---|---|
| `GET /` (preview :4173) | 0,002 s | 893 B |
| JS do bundle | 0,011 s | 241.267 B |
| CSS | 0,004 s | 7.996 B |
| `sw.js` | 0,002 s | 1.665 B |
| `GET /feed?limit=20` (API :3000) | 0,043 s | 35.995 B |

### Lighthouse (3ª e última rodada, com o app final)

Chrome headless-shell 159.0.8154.59 baixado via `@puppeteer/browsers`
(o Chrome do ambiente, `/opt/meta-chromium/chrome`, recusa iniciar
headless: "Hatch WebGL domain policy is required for browser startup").
Comando e JSON cru em `ETAPA3-LOGS/lighthouse.json` /
`lighthouse-run.log`. Mobile, throttling simulado Slow 4G
(RTT 150 ms, 1.638,4 kbps, CPU ×4):

| Métrica | Valor |
|---|---|
| Performance | **100** |
| Acessibilidade | **100** |
| Boas práticas | **96** |
| SEO | **100** |
| First Contentful Paint | 0,9 s |
| Largest Contentful Paint | 0,9 s |
| Time to Interactive | 1,0 s |
| Total Blocking Time | 40 ms |
| Cumulative Layout Shift | 0,06 |
| Speed Index | 1,0 s |

- Boas práticas 96: a única auditoria reprovada é `errors-in-console` —
  todas as entradas são `ERR_TUNNEL_CONNECTION_FAILED` nas miniaturas
  externas (jogada10, vasconoticias, cnnbrasil), bloqueadas pelo proxy de
  saída da VM (a mesma restrição que mantém GE/Lance!/UOL/Gazeta
  inativas). É ambiental, não do app: em rede normal as imagens carregam,
  e o card já esconde a miniatura quando ela falha (`onError`).
- **Não medido:** 4G real e dispositivo real (não há celular Samsung nem
  rede móvel nesta VM). O FCP/LCP de 0,9 s é com throttling simulado do
  Lighthouse, não com 4G de verdade — dito explicitamente.

## 6. Endpoints ao vivo (log `ETAPA3-LOGS/endpoints-live.log`)

Backend no ar (`dist/server.js` rebuildado, Postgres 17.7 :5432):

- `GET /health` → `{"status":"ok","db":"ok","cache":"memory"}`.
- `GET /feed?limit=2` → 200, 2 clusters, `next_cursor` presente.
  Primeiro: "Fluminense e Vasco observam a situação de Carrillo, do
  Corinthians", relevância 95, mercado-da-bola, Jogada10.
- `GET /feed?limit=100` → **58 clusters**, `next_cursor: null`.
- `GET /feed?limit=5` + página 2 com o cursor → 200, 5 clusters.
- `GET /feed?category=jogo&limit=100` → 14 clusters, todos com
  `primary_category === 'jogo'`.
- `GET /articles?q=vasco&limit=3` → 3 artigos (Carrillo; apresentação de
  reforço; Kaio César).
- `GET /sources` → 15 fontes, 9 ativas.
- `GET /categories` → 200, 8 categorias (após a correção §7.2; antes era
  404 — ver §7).
- `GET /clusters/1f325dbc-...` → 200, detalhe com artigos e fontes
  (`ETAPA3-LOGS/cluster-live.json`, `feed-live.json`).
- Header `X-Vasco-News-Disclaimer` presente em todas as respostas.
- CORS ao vivo: `OPTIONS /feed` com `Origin: http://localhost:4173` →
  **204**; `GET /feed` com `Origin` → `access-control-allow-origin: *`.
- App (preview do build, :4173): `GET /` 200, `GET /robots.txt` 200
  (`User-agent: * / Allow: /`), `sw.js` 200, `manifest.webmanifest`
  gerado.

## 7. Erros encontrados e corrigidos durante a Etapa 3

1. **CORS ausente (bloqueador, encontrado pelo Lighthouse):** o app em
   `:4173` buscando a API em `:3000` era bloqueado pelo navegador
   ("blocked by CORS policy"). O `curl` não bloqueia CORS — por isso
   todos os testes por `curl` passavam e o problema só apareceu com
   navegador de verdade. Corrigido com o hook em `src/server.ts` (§3.6)
   + 2 testes. Sem isso o PWA não funcionaria em nenhum navegador.
2. **`GET /categories` 404:** só existia `/api/categories`, embora o
   README documentasse a rota sem prefixo. Corrigido com o alias (§3.6)
   + 1 teste. O app já tinha fallback para a taxonomia fixa, então o
   filtro não quebrou — mas a rota documentada não existia.
3. **Contraste reprovado (Lighthouse, 1ª rodada: A11y 95):** texto branco
   sobre `#0ea5e9` (≈ 2,9:1) nos botões primários e no filtro ativo.
   Trocado para `#0284c7` — ainda reprovou (≈ 4,1:1, 2ª rodada: A11y 96).
   Trocado para `#0369a1` (≈ 5,9:1) — 3ª rodada: **A11y 100**.
4. **`label-content-name-mismatch` (Lighthouse, 2ª rodada):** o botão de
   favorito tinha `aria-label` ("Salvar nos favoritos") divergente do
   texto visível ("☆ Favoritar"). Removido o `aria-label`: o nome
   acessível passa a ser o texto visível; `aria-pressed` segue indicando
   o estado. Teste atualizado.
5. **Vitest da raiz varrendo `app/`:** o primeiro `npm test` do backend
   rodou 128 testes (98 + 30 do app) e 17 falharam por falta de ambiente
   jsdom/setup. Corrigido com `vitest.config.ts` escopando a raiz a
   `test/` (o app tem seu próprio vitest).
6. **TS: union de arrays no detalhe do cluster:** `.map` sobre
   `ClusterMemberDetail[] | ClusterMember[]` inferia o parâmetro como
   interseção e o narrowing de `'excerpt' in a` gerava `{}`. Corrigido
   com anotação explícita do array antes do `.map`.
7. **SEO 91 (1ª rodada):** faltava `robots.txt` no preview. Adicionado
   `app/public/robots.txt` (`Allow: /`) — 3ª rodada: **SEO 100**.
8. **Rodadas do Lighthouse:** 1ª — Performance 100, A11y 95, BP 96
   (CORS bloqueava o feed — o app media vazio), SEO 91. 2ª (após CORS +
   alias + `#0284c7` + robots) — Performance 100, A11y 96, BP 96,
   SEO 100. 3ª (após `#0369a1` + favorito sem aria-label) — Performance
   100, A11y 100, BP 96, SEO 100. O JSON final é o da 3ª rodada.

## 8. Pendências

- **`docker compose up` nunca validado** (sem Docker na VM) — herdada.
- **LLM real não validado** (sem `ANTHROPIC_API_KEY`) — herdada.
- **Fontes inativas** (GE Vasco, Lance!, UOL, Gazeta, 2 canais YouTube)
  — herdada. A mesma restrição de rede bloqueia as miniaturas externas
  no Chrome headless da VM (ver §5).
- **Banco local efêmero** — herdada; re-ingestão é o caminho de
  recuperação (§2).
- **Boas práticas 96 no Lighthouse:** erros de console das miniaturas
  externas bloqueadas pelo proxy da VM — ambiental, não do app.
- **Sem medição em dispositivo real / 4G real** — ver §5.
- **"Em alta" é ranking dos recentes, não global** — ver §3.1. Se a API
  ganhar `?sort=relevance`, trocar a ordenação no app.
- **Favoritos e alertas ainda locais** — sincronização com `favorites` e
  push ficam para a Etapa 4 (com auth).
- **CORS `*`:** adequado hoje (API pública só de leitura); rever se um
  dia houver escrita/autenticação.
- **2 erros de categoria conhecidos nas regras** (Etapa 2, avaliação):
  despedida de jogador como final de copa; patrocínio como semifinal.
  Herdados, sem mudança nesta etapa.
