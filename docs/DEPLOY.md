# Deploy — Vasco News (Etapa 3.5, em preparação)

> **Status: NADA FOI PUBLICADO.** Esta é a fase de preparação: arquivos de
> deploy prontos, preços pesquisados, nenhuma conta criada, nenhum cartão,
> nenhum deploy. O deploy só acontece após o usuário aprovar a hospedagem
> (ver `ETAPA3-5-PREPARACAO.md`).

## Arquitetura do ambiente de teste

```
┌──────────────┐   VITE_API_URL    ┌──────────────────┐   DATABASE_URL   ┌──────────────┐
│  PWA (app/)  │ ────────────────► │  API Fastify     │ ───────────────► │  Postgres    │
│  Vercel      │                   │  Render ou Fly   │                  │  Supabase ou │
│  Hobby US$ 0 │                   │  (ver § Preços)  │                  │  Neon (free) │
└──────────────┘                   └──────────────────┘                  └──────────────┘
                                          ▲
                                   POST /ingest a cada 10 min
                                   (agendador externo, com token —
                                   não há worker gratuito no Render;
                                   na Fly o worker continua existindo,
                                   mesmo container, outro CMD)
```

- **Frontend:** `app/` (React + Vite + PWA). Build estático; a URL da API vem
  de `VITE_API_URL` **em tempo de build** (definir antes do build).
- **API:** raiz do repo, imagem do `Dockerfile` (multi-stage, Node 20).
  CMD padrão: `node dist/server.js` (escuta em `0.0.0.0:$PORT`). O
  servidor escuta a porta PRIMEIRO e os backfills (classificação +
  clusters singleton) rodam DEPOIS do listen, em segundo plano,
  guardados pelo lease da ingestão — a porta não espera mais o backfill
  (antes, ~5,5 min sem listen no deploy e "Port scan timeout" no
  Render). Progresso em `GET /ingestion/status` (objeto `backfill`).
  O start continua `node dist/migrate.js && node dist/seed.js &&
  node dist/server.js`; o `migrate.js` só aplica migrations (falha
  derruba o deploy, como antes).
- **Worker:** mesma imagem, CMD `node dist/worker.js` — ingestão imediata na
  inicialização e depois a cada 10 min (node-cron dentro do processo).
  Existe no `fly.toml` e no `docker-compose.yml`, mas **não no
  `render.yaml`**: não há worker gratuito no Render, então no Render a
  ingestão é via agendador externo chamando `POST /ingest` (ver seção
  abaixo).
- **Banco:** Postgres gerenciado (Supabase Free ou Neon Free — ver § Preços).
  Na primeira subida da API, rodar `node dist/migrate.js && node dist/seed.js`
  (as migrations 001 e 002; o seed cadastra as 15 fontes e as categorias).
- **Redis:** opcional. Sem `REDIS_URL`, a API usa cache em memória
  (comportamento por desenho; `/health` retorna `"cache":"memory"`).
- **LLM:** opcional. Sem `ANTHROPIC_API_KEY`, classificação/resumo usam só as
  regras (fallback explícito, sem custo).

## Variáveis de ambiente (nunca no repositório)

Backend (API e worker) — ver `.env.example`:
- `DATABASE_URL` (obrigatória em produção — URL do Postgres gerenciado)
- `REDIS_URL` (opcional)
- `PORT` (injetada pelo provedor; padrão local 3000)
- `YOUTUBE_API_KEY` (opcional; sem ela, a ingestão do YouTube é pulada)
- `ANTHROPIC_API_KEY` (opcional; sem ela, só regras — ver § LLM)
- `LLM_MODEL=claude-haiku-5-5`, `LLM_BATCH_SIZE=10`,
  `LLM_DAILY_COST_LIMIT_USD=1`
- `INGEST_INTERVAL_MINUTES=10`, `MAX_EXCERPT_CHARS=280`,
  `RSS_FETCH_TIMEOUT_MS=20000`
- `INGEST_TOKEN` (**obrigatório em produção** — sem ele o `POST /ingest`
  recusa tudo com 503; ver seção abaixo). Valor longo e aleatório
  (ex.: `openssl rand -hex 32`), só como variável de ambiente do provedor.
- `API_FOOTBALL_KEY` (**SUPERSEDED na B2.1** — o sync não a usa
  mais; mantida no Render sem uso. O cliente fica no código só para
  o diagnóstico `npm run bolao:check-coverage`, que perdeu o objeto
  para 2027: o plano gratuito não cobre a temporada 2027 — ver
  docs/DECISOES.md, B2.1. A chave nunca vai ao repo, ao chat, a logs
  ou à PR).
- `BOLAO_API_FOOTBALL_LEAGUE_ID=74`, `BOLAO_API_FOOTBALL_SEASON=2027`
  (SUPERSEDED na B2.1 — só o diagnóstico `check-coverage` os lê).
- Envs da FERJ (B2.1, **todos opcionais** — o sync funciona sem
  nenhum deles; ver `.env.example`):
  `BOLAO_FERJ_BASE_URL` (padrão `https://www.fferj.com.br`),
  `BOLAO_FERJ_GENERO` (padrão `MASCULINO`),
  `BOLAO_FERJ_CAMPEONATO_ID` / `BOLAO_FERJ_SERIE_ID` /
  `BOLAO_FERJ_CATEGORIA_ID` (ids de filtro da Central de Jogos —
  desconhecidos para 2027; só preencher quando a FERJ cadastrar o
  campeonato, em janeiro),
  `BOLAO_FERJ_COMPETITION` (trecho exato do rótulo da competição —
  só preencher se a guarda automática falhar quando o rótulo de 2027
  aparecer),
  `BOLAO_FERJ_TIMEOUT_MS` (padrão 20000).
- `DATA_RETENTION_DAYS=30` (opcional; retenção de artigos antigos — ver
  seção abaixo)
- Web Push (opcional; sem as chaves, notificações desligadas de forma
  graciosa e endpoints de assinatura com 503 — ver `docs/DECISOES.md`):
  `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` (par gerado uma vez, ex.:
  `npx web-push generate-vapid-keys`; a privada só no provedor, nunca
  no repo/chat/PR) e `VAPID_SUBJECT` (`mailto:` ou URL https: de
  contato). Opcionais: `PUSH_APP_URL` (base dos links, padrão
  `https://vasnoticias.vercel.app`), `PUSH_MAX_PER_HOUR=3` (teto por
  aparelho), `PUSH_MAX_PER_RUN=3` (teto por rodada).

## Ingestão sem worker — POST /ingest (Etapa 3.5)

Como não há worker gratuito no Render, a ingestão em produção passa a ser
disparada por um agendador externo (cron do provedor, GitHub Actions
agendado, UptimeRobot/cron-job.org ou qualquer chamador HTTP) que chama a
API a cada 10 min:

```
POST https://<api>/ingest        (alias: POST https://<api>/api/ingest)
Authorization: Bearer <INGEST_TOKEN>
# ou, alternativamente:  X-Ingest-Token: <INGEST_TOKEN>
```

- **Sem token ou token errado → 401 JSON**, sem rodar a ingestão.
- **Sem `INGEST_TOKEN` configurado no ambiente → 503 para tudo** — o
  endpoint nunca aceita ingestão sem token, nem em dev (para uso local,
  gere um token descartável na hora, ex.:
  `INGEST_TOKEN=$(openssl rand -hex 16) npm run dev`).
- **Com token válido → 200** com o resumo da rodada (a mesma de
  `npm run ingest:once` / `src/ingest/run.ts`, sem lógica duplicada):
  `{ ok: true, summary: { fetched, inserted, duplicates, duplicatesUrl,
  duplicatesTitle, clustered, errors, skipped }, sources: [...] }`.
- O CORS permite `POST` e os headers `Authorization` / `X-Ingest-Token`
  no preflight; os GETs continuam públicos.
- A ingestão é a mesma em todos os modelos de deploy: o worker (Fly /
  local) chama `runIngest` direto; o agendador externo chama `POST
  /ingest`, que chama o mesmo `runIngest`. Sem token, o agendador não
  consegue disparar nada — guarde o token só no agendador e no provedor.
- Verificação local (Etapa 3.5): log de `ingest-endpoint` (removido do
  repositório na limpeza; curl com e sem token contra o backend local).

## Sincronização do Bolão — POST /bolao/admin/sync (B2.1, FERJ)

O Bolão NÃO usa placar ao vivo nem polling: a carga de jogos e
resultados é uma sincronização programada DIÁRIA via FERJ (Central
de Jogos, oficial, gratuita, sem chave nem login — ver
docs/DECISOES.md, B2.1). O agendador externo é o mesmo modelo do
`POST /ingest` — 1 chamada por dia, de manhã (ex.: 09:00 BRT, após
a rodada anterior), com o MESMO `INGEST_TOKEN`:

```
POST https://<api>/bolao/admin/sync        (alias: POST https://<api>/api/bolao/admin/sync)
Authorization: Bearer <INGEST_TOKEN>
# corpo opcional: { "edition_id": "<uuid>", "force": false }

GET https://<api>/bolao/admin/sync/status?edition_id=<uuid>
Authorization: Bearer <INGEST_TOKEN>
```

- **Sem token ou token errado → 401 JSON**; **sem `INGEST_TOKEN`
  configurado → 503** (mesmo padrão do `/ingest`).
- **Com token válido → 202** com `run_id` + `started_at`; a rodada
  roda em segundo plano e o resumo fica em `GET .../status`
  (`last_run` + contagens do banco + uso da FERJ no dia —
  `ferj_usage_today`).
- **Sem chave: a FERJ não precisa de chave** (B2.1) — com a página
  vazia fora da temporada, a rodada completa ok com 0 jogos; em
  temporada (jan–mar), 0 blocos detectados falha com erro
  explícito (layout pode ter mudado). Se a FERJ bloquear o
  acesso (403/429) ou o layout mudar, a rodada termina com erro
  explícito no `last_run.error`, sem retries agressivos.
- **Orçamento:** 1 requisição por rodada (a visão do mês, que já
  traz os placares dos encerrados). Nos dias 1–3 do mês, 2 (mês
  corrente + anterior). Dia de rodada (6 jogos): 1. Dia sem jogos: 1.
- **Agendador:** `.github/workflows/bolao-sync.yml` **já está no
  repositório** (PR #31, merge `2cd7dd4b`, 2026-12-09; cron diário
  12:00 UTC = 09:00 BRT, secret `INGEST_TOKEN`) — nada a criar
  manualmente. Alternativa sem Actions: cron-job.org ou qualquer
  chamador HTTP com o mesmo POST.
- **Manual/local:** `npm run bolao:sync [-- --force]` (não precisa de
  chave) imprime o resumo JSON da rodada.
- **Antes da 1ª sincronização real:** nada a confirmar por chave —
  a 1ª rodada real é a do workflow diário após o deploy; verificar
  em `GET /bolao/admin/sync/status` (`last_run.source` deve ser
  `'ferj'` e `ok` true). Até a tabela detalhada (início de janeiro
  de 2027), os jogos entram **sem hora** (`kickoff_at` NULL) e o
  travamento de palpites no apito fica impreciso — as horas chegam
  pelo próprio sync quando a FERJ publicar, sem código novo.

## Retenção de dados — DATA_RETENTION_DAYS (Etapa 3.5)

- **Corte:** artigos com `published_at` mais antigo que
  `DATA_RETENTION_DAYS` (padrão **30**, configurável em `src/config.ts`)
  são removidos ao fim de **cada rodada de ingestão** (não-dry-run), numa
  transação, em best-effort — se a retenção falhar, só loga
  (`retention_error`); a ingestão não falha por causa dela.
- **Como:** `DELETE` direto, sem arquivo (os artigos são reingeríveis das
  fontes). Implementação em `src/ingest/retention.ts` (`runRetention`).
- **O que é removido junto:** `article_scores`, `article_categories`,
  `article_clusters` e `favorites` do artigo (as FKs já são
  `ON DELETE CASCADE`, mas a rotina apaga explicitamente para contar por
  tabela). Clusters que ficam sem nenhum artigo são removidos como
  órfãos; clusters que ainda têm membros permanecem, mesmo que o
  representante tenha sido apagado (`representative_article_id` vira
  NULL por `ON DELETE SET NULL`). Artigos com `published_at` NULL nunca
  são removidos (não dá para julgar a idade).
- **Manual:** `npm run retention [-- --days N]` (usa `DATA_RETENTION_DAYS`
  ou o `--days` informado) e imprime o resumo JSON.
- **Por que ao fim da ingestão e não 1x/dia no worker:** com o fim do
  worker no Render, a retenção precisa rodar onde quer que a ingestão
  rode — acoplada à rodada, ela funciona no worker, no `POST /ingest` e
  no CLI, sem depender de nenhum agendador extra. O custo é um DELETE
  por rodada sobre o índice de `published_at`.
- Verificação local (Etapa 3.5): log de `retencao` (removido do
  repositório na limpeza; 3 artigos de teste com 40 dias foram removidos;
  o banco voltou ao estado anterior).

Frontend (`app/.env`, em tempo de build):
- `VITE_API_URL` — URL pública da API (ex.: `https://vasco-news-api.onrender.com`)

## Arquivos de deploy (nesta branch)

| Arquivo | Uso |
|---|---|
| `Dockerfile` | Imagem multi-stage da API/worker (corrigido na Etapa 3.5: a versão anterior fazia `npm ci --omit=dev` e depois `npm run build`, mas o `tsc` é devDependency — o build falharia na imagem) |
| `.dockerignore` | Fora `node_modules`, `dist`, logs e dados do contexto do build |
| `render.yaml` | Blueprint Render: só a API (web) — **sem worker** (não há
worker gratuito no Render); a ingestão é via agendador externo chamando
`POST /ingest` a cada 10 min |
| `fly.toml` | Fly.io: processos `api` + `worker` na mesma imagem |
| `app/vercel.json` | Headers do service worker no Vercel (`sw.js` sem cache) |
| `docker-compose.yml` | Ambiente local (Postgres 16 + Redis 7 + API + worker) — **nunca validado com Docker** (não há Docker nesta VM) |

## Preços verificados (pesquisa de 2026-12-08, páginas oficiais)

Uso de teste do Vasco News: poucas dezenas de acessos/dia, ingestão a cada
10 min, ~300–400 artigos no banco, frontend PWA estático.

### Frontend — Vercel Hobby: US$ 0/mês

- Fontes: https://vercel.com/pricing, https://vercel.com/docs/plans/hobby,
  https://vercel.com/docs/limits/fair-use-guidelines (acesso 2026-12-08).
- Limites: 100 GB de transferência/mês, 1 milhão de requisições CDN,
  200 projetos, 100 deploys/dia, 50 domínios/projeto. Sem cartão para o Hobby.
- Ressalva importante: o Hobby é restrito a **uso pessoal não comercial** —
  um portal que vá monetizar (ads/assinatura) não se enquadra; para teste
  pessoal sem monetização, ok.
- Quando estoura: recurso pausado (em geral por 30 dias), sem compra avulsa
  no Hobby. Próxima faixa: Pro, US$ 20/mês por assento (inclui US$ 20 de
  crédito de uso).
- Veredito: ✅ serve para o PWA estático em teste — 100 GB e 1M de
  requisições são folgados.

### API + worker — Render Free: NÃO serve para rodar 24/7

- Fontes: https://render.com/pricing, https://docs.render.com/free
  (acesso 2026-12-08).
- Web service Free **dorme após 15 min sem tráfego** (acordar leva ~1 min);
  750 h de instância Free/workspace/mês (≈ 1 serviço acordado 24/7);
  sem disco persistente, sem SSH, filesystem efêmero.
- **Background worker e cron job NÃO têm plano gratuito no Render.**
- Postgres Free: expira 30 dias após a criação e depois o banco é
  **apagado com os dados**; 1 GB, sem backups, sem pooling.
- Sem cartão para instâncias Free.
- Custo honesto mínimo no Render: API US$ 7 + worker US$ 7 + Postgres US$ 6
  = **~US$ 20/mês** (valores do pricing oficial, corroborados por guias de
  dez/2026 — a tabela da página oficial veio só como FAQ no texto extraído).
- Veredito: ⚠️ só para testes manuais (cold start de ~1 min); **worker de
  ingestão a cada 10 min é incompatível com o free**.

### API + worker — Railway Free: só no Trial de 30 dias

- Fontes: https://railway.com/pricing, https://docs.railway.com/pricing/free-plan
  (acesso 2026-12-08).
- Free: **US$ 5 de crédito de uso/mês**, sem rollover (até o início de
  dez/2026 era US$ 1 — valor atual US$ 5, verificado na página oficial).
  1 projeto, até 3 serviços, 1 vCPU / 0,5 GB RAM por serviço. Sem cartão.
- Serviços **dormem após 5–10 min sem tráfego de saída**; sem domínios
  personalizados, sem cron jobs, sem escolha de região no Free.
- Trial (toda conta nova): US$ 5 únicos, 30 dias, sem cartão; serviços
  **não dormem** no trial. Ao fim, os deploys param.
- Quando o crédito acaba, os serviços param até o próximo ciclo.
  Próxima faixa: Hobby US$ 5/mês (inclui US$ 5 de uso), always-on, cron jobs.
- Veredito: ⚠️ API + worker + banco acordados custam bem mais que US$ 5/mês
  (só 0,5 GB de RAM 24/7 já consome os US$ 5). Custo honesto mínimo:
  **Hobby US$ 5/mês** (uso total estimado US$ 5–15/mês).

### Banco gerenciado — Supabase Free: US$ 0/mês

- Fontes: https://supabase.com/pricing e o espelho oficial de conteúdo
  https://supabase.com/llms-full.txt (a página de preços é JS e o fetch
  retornou só o FAQ; os números foram confirmados no `llms-full.txt`
  oficial, que reproduz a mesma tabela) — acesso 2026-12-08.
- Limites: **500 MB de banco por projeto**, 2 projetos ativos por
  organização, CPU compartilhada / 500 MB RAM, API requests ilimitadas,
  Auth 50.000 MAU, file storage 1 GB, egress 5 GB + 5 GB cached egress,
  Edge Functions 500.000 invocações/mês. Sem backups automáticos, sem
  PITR, sem branching; retenção de logs 1 dia.
- **Pausa após 1 semana de inatividade** — projeto pausado fica
  indisponível até retomada manual no dashboard; a próxima requisição
  falha, não acorda sozinha. Projetos pagos nunca pausam.
- Sem cartão para o Free (a doc oficial só exige cartão nos planos pagos).
- Quando estoura: não há cobrança por excedente no Free — o caminho é o
  upgrade para o Pro, a partir de **US$ 25/mês** (8 GB de disco, 250 GB
  egress, nunca pausa).
- Veredito: ✅ **melhor encaixe para o banco.** 300–400 artigos ocupam
  poucos MB (muito abaixo dos 500 MB); egress irrisório. E a ingestão a
  cada 10 min é uma vantagem aqui: atividade constante impede a pausa de
  1 semana. O risco só aparece se a ingestão parar por mais de 7 dias.

### Banco gerenciado — Neon Free: US$ 0/mês (com alerta)

- Fontes: https://neon.com/pricing (página indica "Last updated on
  December 8, 2026") e https://neon.com/docs/introduction/plans —
  acesso 2026-12-08.
- Limites: **1 GB de storage por projeto** (20 GB total na conta),
  **100 CU-hours por projeto/mês** (1 CU ≈ 4 GB RAM; autoscaling até 2 CU;
  tamanho padrão 0,25 CU = 1 GB RAM), 10 branches por projeto, egress
  5 GB/projeto/mês, 100 projetos. Sem cartão ("no credit card required").
- **Scale-to-zero após 5 min de inatividade** — acorda sozinho na próxima
  query, tipicamente em poucas centenas de ms; não há pausa de projeto.
  Se esgotar as 100 CU-hours ou os 5 GB de egress, o compute é suspenso
  até o próximo período (conexões falham com SQLSTATE 53000).
- Quando estoura: suspensão até o mês seguinte; para pagar por uso, Launch
  (pay-as-you-go): compute US$ 0,106/CU-hour, storage US$ 0,35/GB-mês.
- Veredito: ⚠️ serve, mas com alerta sério: a cadência de 10 min combinada
  com o scale-to-zero de 5 min deixa as CU-hours no limite — estimativa
  (cálculo sobre os números oficiais, não garantia do fornecedor):
  ~5–6 min ligado a cada 10 min ≈ 90–108 CU-hours/mês, no limite ou acima
  das 100. Mitigação: ingestão a cada 30 min (~36 CU-hours/mês) ou
  monitorar o consumo no console. Por isso o Neon é a alternativa, não a
  primeira escolha.

### API + worker — Fly.io Free: US$ 0/mês faturado (com cartão)

- Fontes: https://docs.fly.io/about/free-plan (doc atualizada em
  2026-12-08T18:31:49Z) e https://docs.fly.io/about/pricing —
  acesso 2026-12-08.
- Free: **US$ 5 de uso por mês** (não é recurso ilimitado, é crédito),
  até 3 Machines, volumes até 5 GB cada. Preços unitários nas regiões
  mais baratas (iad/ewr): `shared-cpu-1x` 256 MB = **US$ 2,19/mês**
  sempre ligada; 512 MB = US$ 3,69/mês; egress US$ 0,02/GB (América do
  Norte/Europa).
- **Cartão:** sem cartão, crédito único de US$ 1 válido por 7 dias, e cada
  Machine é parada após 5 minutos de execução contínua — inviável para API
  sempre ligada ou ingestão periódica. **Com cartão: US$ 5 de uso todo mês**
  (renova dia 1º); a org continua no Free, o cartão não muda o plano para
  Pay As You Go.
- **Armadilha ao estourar:** ao esgotar os US$ 5, a org **migra
  automaticamente para Pay As You Go e os US$ 5 do mês são removidos — o
  mês inteiro passa a ser cobrado pelas tarifas padrão desde o primeiro
  centavo**, não só o excedente.
- Conta para o Vasco News (região iad): API 256 MB (US$ 2,19) + worker
  256 MB (US$ 2,19) = **US$ 4,38/mês — dentro dos US$ 5, sobrando US$ 0,62**
  (margem fina; monitorar o uso no dashboard). Não cabe junto com o
  Postgres da Fly (Developer US$ 4/mês): US$ 6,19 > US$ 5 — por isso o
  banco fica fora da Fly (Supabase Free).
- Veredito: ✅ serve para API + worker 24/7 dentro do crédito, **desde
  que com cartão cadastrado e na região iad** (o `fly.toml` já usa `iad`;
  `gru` custaria mais e poderia estourar os US$ 5).

## Recomendação principal — custo total US$ 0,00/mês faturado

| Parte | Provedor / plano | Custo mensal |
|---|---|---|
| Frontend PWA | Vercel Hobby | US$ 0,00 |
| API + worker (2× 256 MB, iad) | Fly.io Free (US$ 5 de uso) | US$ 0,00 faturado (US$ 4,38 de uso) |
| Postgres gerenciado | Supabase Free (500 MB) | US$ 0,00 |
| **Total** | | **US$ 0,00/mês** |

- **O que o usuário precisa fazer/aprovar:** criar conta na Vercel
  (sem cartão), no Supabase (sem cartão) e na Fly.io (**com cartão
  cadastrado — o cartão é o único ponto que exige aprovação expressa**;
  sem ele, o Free da Fly é inutilizável para este uso). Nenhum dos três
  cobra nada nesse desenho, desde que o uso fique dentro dos limites
  (API + worker 256 MB em iad, banco < 500 MB).
- **Riscos honestos desta recomendação:** (1) margem fina na Fly
  (US$ 4,38 de US$ 5,00) — se o uso passar de US$ 5, a org migra para
  Pay As You Go e o mês inteiro é cobrado desde o 1º centavo; mitigação:
  monitorar o uso no dashboard da Fly e manter as máquinas em 256 MB em
  `iad`; (2) Vercel Hobby é só para uso pessoal não comercial — se o
  Vasco News for monetizar (ads/assinatura), precisa do Pro (US$ 20/mês);
  (3) Supabase Free pausa após 1 semana sem atividade — a ingestão a
  cada 10 min impede isso, mas se a ingestão parar por mais de 7 dias é
  preciso retomar manualmente no dashboard; (4) sem backups automáticos
  no Supabase Free — os artigos são reingeríveis das fontes, risco baixo.
- **Por que não as outras opções:** Render Free dorme após 15 min e não
  tem worker gratuito (mínimo honesto ~US$ 20/mês); Railway Free dorme
  após 5–10 min, não tem cron e US$ 5/mês não sustentam API + worker +
  banco acordados (mínimo honesto Hobby US$ 5/mês); Neon Free como banco
  deixa as CU-hours no limite com ingestão a cada 10 min.

## Alternativa — US$ 0,00/mês, sem cartão em lugar nenhum

Vercel Hobby (frontend) + Supabase Free (banco) + **Render Free (API)**:
US$ 0,00, nenhum cartão. **Mas:** a API dorme após 15 min sem tráfego
(cold start de ~1 min) e **não há worker gratuito** — a ingestão a cada
10 min não roda sozinha 24/7; o feed só atualiza quando alguém acorda a
API (acesso manual) ou por gatilho externo. Com o `POST /ingest` (Etapa
3.5), o gatilho externo passa a ser um agendador chamando a API a cada
10 min com o token — o que mantém o feed atualizado sempre que a API
acorda, mas a API dormida entre chamadas continua dependendo do cold
start a cada ciclo. Serve como ambiente de teste para abrir no celular e
clicar, não como ambiente sempre atualizado.
Se o usuário preferir não cadastrar cartão em lugar nenhum, esta é a
opção honesta — com essa limitação explícita.

## Agendador externo (Etapa 3.5 — escolha verificada)

- **Escolhido: cron-job.org** (grátis, sem cartão nas páginas oficiais,
  intervalo mínimo 1 min; https://cron-job.org/,
  https://cron-job.org/en/faq/ — consulta 2026-12-08). Job:
  `POST https://<api>/ingest` com header `Authorization: Bearer
  <INGEST_TOKEN>` (ou `X-Ingest-Token`), a cada 10 min. Limites:
  timeout 30s, resposta até 64 KB, desativa após 25 falhas consecutivas.
  O mesmo ping a cada 10 min mantém a API Render acordada (sleep após
  15 min sem tráfego).
- Alternativa: UptimeRobot Free (monitor, não agendador; intervalo
  mínimo 5 min; https://uptimerobot.com/pricing/).
- **Horas da Render (confirmado em https://docs.render.com/free,
  2026-12-08): 750h de instância Free/workspace/mês.** Mês de 30 dias
  (720h) → sobra 30h; 31 dias (744h) → sobra 6h; fevereiro (28 dias)
  → sobra 78h. Vale para **1 único web service**; 2 serviços acordados
  (API + worker) precisariam de 1.440–1.488h/mês e NÃO cabem — por isso
  o worker saiu do `render.yaml` e a ingestão é via `POST /ingest`.
  Detalhe nos preços oficiais verificados na Etapa 3.5 (arquivo removido
  do repositório na limpeza).

## Passo a passo do deploy (a executar SÓ após aprovação da hospedagem)

1. Usuário cria a conta no provedor escolhido (a conta é dele; nenhum
   cartão sem aprovação expressa).
2. Criar o Postgres gerenciado (Supabase/Neon) e copiar a `DATABASE_URL`
   (usar a URL com pooler, se o provedor oferecer).
3. Deploy da API (Render/Fly/Railway, conforme a decisão): conectar o repo,
   branch `etapa-3-5-ambiente-de-teste` (ou a `main`, após merge), definir
   as variáveis de ambiente, rodar migrate + seed uma vez.
4. Deploy do worker (mesma imagem, CMD `node dist/worker.js`) — **só na
   Fly.io** (o `fly.toml` já tem os processos `api` + `worker`). No Render
   não há worker: configure o agendador externo para chamar
   `POST /ingest` com o `INGEST_TOKEN` a cada 10 min (ver seção
   "Ingestão sem worker").
5. Deploy do frontend no Vercel: importar o repo, Root Directory `app`,
   Framework Vite, `VITE_API_URL` = URL pública da API, deploy.
6. Verificar: `GET /health` da API, ingestão gravando no banco
   (`SELECT COUNT(*) FROM articles` antes/depois), abrir o app no celular,
   rodar o Lighthouse contra a URL publicada.
7. Registrar as URLs públicas e os resultados em `ETAPA3-5-VERIFICACAO.md`.

## O que ainda NÃO foi validado

- `docker build` / `docker compose up` — sem Docker nesta VM (o Dockerfile
  multi-stage foi corrigido por revisão, não por build).
- Nenhum deploy real em nenhum provedor (esta fase é só preparação).
- LLM real (Anthropic) — sem `ANTHROPIC_API_KEY` nesta VM; a avaliação dos
  60 artigos com LLM real não pode ser rodada aqui. A avaliação com
  regras/mock já existe (relevância 100%, categoria 96,7% — Etapa 2).
- Lighthouse contra URL publicada — só existe o Lighthouse local simulado
  da Etapa 3 (Performance 100, FCP/LCP 0,9 s, 4G simulado).
- 4G real e celular Samsung real — sem dispositivo nesta VM.
