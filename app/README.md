# Vasco News — App (PWA, Etapa 3)

PWA em React + Vite + TypeScript (mobile-first) que consome a API do
backend (`src/` na raiz do repo). Não reimplementa backend nem muda o
schema: no feed, só título, trecho curto, miniatura e link para a fonte
original. O texto completo só aparece no detalhe da matéria, quando o
backend coletou (GET /articles/:id, `republicado_integral`) — nunca
inventado, sempre com autor, fonte e link para a fonte original. Vídeos:
só o player oficial do YouTube e o link original — nada é baixado nem
hospedado.

> **Aviso:** projeto independente, sem vínculo oficial com o Club de
> Regatas Vasco da Gama. O disclaimer aparece em todas as telas. Não
> usamos escudo nem logos de terceiros.

## Telas

| Aba | O que faz |
|---|---|
| Feed | Clusters do `GET /feed`, cronológico, com filtro por categoria, scroll infinito (cursor do backend) e pull-to-refresh |
| Vídeos | `GET /videos`, cards com miniatura/duração/canal/data, filtros por canal/categoria/ao vivo, player com iframe oficial do YouTube (ou link, se o embed for bloqueado) |
| Buscar | `GET /articles?q=` (full-text em português) + filtro por fonte; tocar num resultado abre o detalhe do artigo |
| Favoritos | Salvos no aparelho (localStorage) |
| Config | Tema escuro/claro + alertas por tema (só interface nesta etapa) |

Detalhe do cluster: resumo + todos os artigos do fato, cada um com seu
link "Ler na fonte original". Cada artigo tem o botão "Ler matéria
completa": com `full_text`, exibe o texto integral com autor (quando
houver), fonte e link; sem ele, fica o trecho + link, como antes.

Detalhe do artigo (a partir da busca): o mesmo botão "Ler matéria
completa" do detalhe do cluster, reutilizado para um artigo avulso —
inclusive para artigos sem cluster, que o detalhe de cluster nunca
alcançaria. Sem `full_text`, mostra "Texto completo não disponível para
esta matéria." + trecho + link.

## Como rodar

Pré-requisitos: Node 20+ e o backend no ar (ver README da raiz).

```bash
cd app
cp .env.example .env   # VITE_API_URL=http://localhost:3000
npm install
npm run dev            # http://localhost:5173
npm run build          # build de produção em app/dist
npm run preview        # serve o build em http://localhost:4173
npm test               # 81 testes (vitest + Testing Library)
```

### Apontar para o backend

A URL da API vem de `VITE_API_URL` (`.env`), com default documentado
`http://localhost:3000` para desenvolvimento local. Em produção, defina
`VITE_API_URL` com a URL pública da API **antes do build** (o Vite embute
o valor no bundle). Nenhum valor fixo no código além do default local.

O backend precisa responder com CORS (hook em `src/server.ts`, Etapa 3):
sem ele o navegador bloqueia o fetch quando o app está em outra origem —
o `curl` não bloqueia, então o problema só aparece no navegador de
verdade (foi assim que foi encontrado, via Lighthouse).

## Vídeos — aba nova (Etapa 3.7)

A aba "Vídeos" substitui a "Em alta" na barra inferior (decisão do
Marlon). Consome o `GET /videos` do backend (PR #16): cards com
miniatura, duração, canal e data, filtros por canal (os 4 canais de
`config/youtube.channels.json`), categoria e ao vivo, scroll infinito
(cursor do backend). O player é só o iframe oficial do YouTube
(`embed_url`); se o vídeo não permite incorporação (`embed_allowed:
false`) ou o embed for bloqueado, o botão "Abrir no YouTube" (sempre
visível, com o link original) é o caminho. Nada é baixado, cortado nem
hospedado. A aba pode começar vazia até a primeira rodada de ingestão
de vídeos — lista vazia é estado vazio ("Nenhum vídeo ainda"), nunca
erro.

## Offline — o que fica e o que não fica

- **Fica offline:** o último feed carregado (até 100 clusters, em
  IndexedDB) e as imagens já baixadas (service worker, CacheFirst, 7
  dias). As respostas GET da API também são cacheadas pelo service worker
  (NetworkFirst, 1 dia).
- **Não fica offline:** busca (precisa do índice full-text do Postgres),
  detalhe de cluster nunca aberto e qualquer conteúdo novo. Offline o app
  mostra o que já foi visto, com aviso "você está offline" — nunca como
  se fosse atualizado.
- Favoritos e preferências de alertas/tema vivem em localStorage e
  funcionam offline.

## Favoritos e alertas — preparação para o backend

- **Favoritos:** hoje só localStorage, com um retrato do cluster (título,
  resumo, fonte, link, relevância). Quando houver auth, a sincronização
  usa a tabela `favorites` do backend (`db/migrations/001_init.sql`) — o
  `id` do cluster já é a chave; nenhuma migration nova foi necessária.
- **Alertas:** as preferências por tema (`jogo`, `mercado-da-bola`,
  `base`, `saf`, `bastidores`) são salvas localmente, opt-in (tudo
  desligado por padrão). O envio (push) é da Etapa 4 — ligar um tema
  aqui **não** dispara nenhuma notificação hoje.

## Performance (medido, ver ETAPA3-VERIFICACAO.md)

Orçamento: JS < 250 kB (gzip < 100 kB), CSS < 10 kB (gzip < 5 kB),
primeiro conteúdo < 1 s em 4G simulado.

Medido no build de produção:

- JS: 241,20 kB (gzip 74,89 kB); CSS: 8,10 kB (gzip 2,35 kB);
  `dist/` total 275.774 bytes.
- Lighthouse (headless Chrome, mobile, 4G simulado): Performance 100,
  Acessibilidade 100, Boas práticas 96, SEO 100; FCP 0,9 s, LCP 0,9 s,
  TTI 1,0 s, TBT 40 ms, CLS 0,06.
- Boas práticas 96: os erros de console são as miniaturas externas
  bloqueadas pelo proxy de saída da VM (`ERR_TUNNEL_CONNECTION_FAILED`) —
  ambiental, não do app; em rede normal as imagens carregam (e o card
  esconde a imagem quando ela falha).
- Sem dispositivo real nem 4G real nesta VM: os números acima são do
  Lighthouse com throttling simulado + tempos locais de `curl`. Não há
  medição em celular Samsung real.

## Acessibilidade

- Alvos de toque ≥ 44 px, navegação por abas com `aria-current`,
  `aria-pressed` nos favoritos/filtros, `role="switch"` nos alertas,
  `role="status"`/`role="alert"` nos estados de carga/erro.
- Contraste ≥ 4,5:1 no texto (o acento sólido dos botões é `#0369a1`,
  ≈ 5,9:1 com branco — o `#0ea5e9` original reprovou no Lighthouse).
- `prefers-reduced-motion` desliga o shimmer do skeleton.

## Estrutura

```
app/
  index.html            <- título, meta, manifest
  public/icon.svg       <- ícone (faixa branca com VN em vermelho, sem escudo)
  public/logo.svg       <- logo (faixa branca, VASCO NEWS em vermelho, Portal independente)
  public/robots.txt     <- Allow: / (SEO)
  src/main.tsx          <- entrada
  src/App.tsx           <- header, abas, detalhe, tema, online/offline
  src/api.ts            <- cliente da API (VITE_API_URL)
  src/types.ts          <- tipos do contrato da API
  src/lib/format.ts     <- datas relativas em pt-BR
  src/lib/storage.ts    <- favoritos, alertas, tema (localStorage)
  src/lib/offline.ts    <- cache do feed (IndexedDB)
  src/components/       <- ClusterCard, ArticleCard, ClusterDetail, ArticleFullText, ArticleDetail, Skeleton, Disclaimer, VideoCard, VideoPlayer
  src/pages/            <- Feed, Vídeos, Busca, Favoritos, Config
  src/styles.css        <- temas escuro (padrão) + claro, mobile-first
  src/videos.css        <- estilos da aba de Vídeos (Etapa 3.7)
  src/article-full.css  <- estilos da matéria completa (Etapa 3.8)
  src/test/             <- 81 testes
  vite.config.ts        <- React + PWA (Workbox) + vitest (jsdom)
```

## Pendências herdadas (não resolvidas aqui)

- `docker compose up` nunca validado (sem Docker na VM).
- LLM real não validado (sem `ANTHROPIC_API_KEY`).
- Fontes GE/Lance!/UOL/Gazeta e YouTube inativas.
- Banco local efêmero (re-ingestão é o caminho de recuperação).

