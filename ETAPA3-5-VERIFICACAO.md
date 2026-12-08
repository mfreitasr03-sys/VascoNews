# ETAPA 3.5 — Ambiente de teste online (registro real, 2026-12-08)

> **Status: IMPLEMENTAÇÃO CONCLUÍDA LOCALMENTE. DEPLOY NÃO EXECUTADO.**
> O código para publicar está pronto (endpoint com token, retenção, configs
> de deploy) e o PR desta branch será aberto, mas **não há nenhuma URL
> publicada**: criar as contas no Vercel, Supabase e Render exige login
> interativo no navegador (conta do usuário), o que um subagente não pode
> fazer. O passo exato que travou está em §7 — nada foi fingido.

## 1. Ponto de partida (verificado)

- `main` remota = `419b43f00919caaa68ea7127efc90dc155692566` (merge do PR #3),
  confirmada por `git ls-remote` antes de começar — idêntica ao informado.
- Branch `etapa-3-5-ambiente-de-teste`, a partir de `419b43f`, com a
  preparação anterior (docs/DEPLOY.md, render.yaml, fly.toml,
  app/vercel.json, Dockerfile multi-stage, ETAPA3-5-PREPARACAO.md).
- Hospedagem aprovada por Marlon: **Vercel + Supabase + Render Free, sem
  cartão em lugar nenhum**, com agendador gratuito externo chamando o
  endpoint de ingestão a cada 10 min.

## 2. Endpoint de ingestão com token (requisito 1) ✅

- `POST /ingest` (+ alias `POST /api/ingest`) em `src/server.ts`.
- Token via env `INGEST_TOKEN`, aceito em `Authorization: Bearer <token>`
  **ou** `X-Ingest-Token` (comparação com `timingSafeEqual`).
- Sem token ou token errado → **401 JSON** `{"error":"token de ingestao
  invalido"}`, sem rodar ingestão. Sem `INGEST_TOKEN` no ambiente →
  **503** para tudo (nunca aceita sem token, nem em dev).
- Com token válido → **200** com `{ok, summary: {fetched, inserted,
  duplicates, duplicatesUrl, duplicatesTitle, clustered, errors, skipped},
  sources: [...]}` — reutiliza `runIngest()` de `src/ingest/run.ts`.
- CORS ajustado: `Allow-Methods: GET, POST, OPTIONS`, `Allow-Headers`
  inclui `Authorization, X-Ingest-Token`; GETs seguem públicos.
- `.env.example` com `INGEST_TOKEN=` vazio + comentário. **Nenhum token
  real no repositório** (grep confirma; o token descartável do teste ao
  vivo ficou só em `/tmp/ingest-token-3-5.txt`, chmod 600).
- **Verificação ao vivo** (log em `ETAPA3-5-LOGS/ingest-endpoint.log`):
  sem token → 401; token errado (Bearer e X-Ingest-Token) → 401;
  preflight OPTIONS → 204 com POST + headers; Bearer válido → 200
  (`fetched 340, inserted 1, duplicates 339, errors 0`); `/api/ingest`
  com X-Ingest-Token → 200 (`fetched 340, inserted 0`).
- Testes: `test/ingest-token.test.ts` (7 testes).

## 3. Preços e limites oficiais + horas da Render (requisito 2) ✅

Detalhe completo em `ETAPA3-5-LOGS/precos-oficiais.md` (re-verificação
de 2026-12-08, ~18:34–18:40 -03). Links oficiais usados:

- Vercel Hobby: https://vercel.com/pricing —
  https://vercel.com/docs/plans/hobby —
  https://vercel.com/docs/limits/fair-use-guidelines
- Supabase Free: https://supabase.com/pricing —
  https://supabase.com/llms-full.txt
- Render Free: https://render.com/pricing — https://docs.render.com/free
- Agendador: https://cron-job.org/ — https://cron-job.org/en/faq/
- Alternativa de monitor: https://uptimerobot.com/pricing/

**Conta das horas da Render — VEREDITO: COBRE (para a API sozinha).**
Número oficial re-confirmado em https://docs.render.com/free:
**750 horas de instância Free por workspace por mês corrido.**

| Mês | Horas no mês | Horas Free | Sobra |
|---|---|---|---|
| 30 dias | 720h | 750h | **+30h** |
| 31 dias | 744h | 750h | **+6h** (margem mínima) |
| Fevereiro (28 dias) | 672h | 750h | **+78h** |

Ping a cada 10 min < 15 min de idle → a instância **nunca dorme**;
enquanto dorme, as horas **não** são consumidas (fonte oficial), mas
acordar leva ~1 min. **Ressalva:** as 750h são por workspace,
compartilhadas. API + worker como 2 serviços acordados precisariam de
1.440–1.488h/mês — **NÃO cobre**; além disso o Render não tem plano
Free para background worker/cron job (só web service, Key Value e
Postgres). O "cobre" vale para **1 único web service Free** — por isso
a ingestão roda via `POST /ingest` chamado pelo agendador externo, e
o worker foi removido do `render.yaml`.

**Agendador escolhido: cron-job.org** — gratuito ("entirely free of
charge", financiado por doações), sem menção a cartão nas páginas
oficiais, intervalo mínimo de 1 min (10 min suportado), aceita POST com
headers/body. Limites: timeout de 30s, resposta até 64 KB, sem garantia
de pontualidade, desativa após 25 falhas consecutivas. UptimeRobot Free
(US$ 0, "No credit card required!", intervalo mínimo 5 min) fica como
alternativa de keep-alive/monitor, mas é monitor, não agendador.

Outros preços re-confirmados: Vercel Hobby US$ 0 (100 GB transferência,
1M req. CDN); Supabase Free US$ 0 (500 MB de banco, pausa após 1 semana
sem atividade); Render Free Postgres expira 30 dias após a criação e
depois é apagado com os dados (1 GB, sem backups). Itens marcados como
"não confirmado" no arquivo de preços: restrição de uso não comercial
do Vercel Hobby, "sem cartão" no Supabase/Render Free (sem frase
explícita nas páginas consultadas hoje) e a retenção de logs de 1 dia
no Supabase Free.

## 4. Retenção de dados (requisito 3) ✅

- Env `DATA_RETENTION_DAYS`, **padrão 30 dias**, lido em `src/config.ts`
  (`npm run retention [-- --days N]`, `src/ingest/retention.ts`).
- **Onde roda: ao fim de cada rodada de ingestão** (não-dry-run), em
  transação, best-effort (falha só loga `retention_error`, não derruba
  a ingestão). Com o fim do worker no Render, a retenção precisa rodar
  onde quer que a ingestão rode — acoplada à rodada, funciona no worker,
  no `POST /ingest` e no CLI, sem agendador extra.
- **O que remove (DELETE direto, sem arquivo):** artigos com
  `published_at < agora − dias` + `article_scores`,
  `article_categories`, `article_clusters` e `favorites` (FKs já são
  `ON DELETE CASCADE`, mas a rotina apaga explicitamente para contar por
  tabela); clusters sem nenhum artigo são removidos; clusters com
  membros sobrevivem. Artigos com `published_at` NULL nunca são
  removidos.
- **Teste real** (log em `ETAPA3-5-LOGS/retencao.log`): 3 artigos de
  teste com 400 dias + scores/categorias/2 clusters/favorito.
  `npm run retention -- --days=365` removeu **3 artigos, 3 scores,
  3 categorias, 3 vínculos, 1 favorito, 1 cluster órfão**; o cluster
  misto sobreviveu com o artigo real. Banco voltou ao estado anterior
  exato (378 artigos, 309 scores, 397 cats, 310 links, 290 clusters,
  0 favs, 0 resíduos de teste).
- **Atenção:** o banco local já tem **20 artigos reais com >30 dias**
  (mais antigo 2026-10-31). Por isso o teste real usou 400 dias +
  `--days=365`, e o servidor ao vivo rodou com
  `DATA_RETENTION_DAYS=365`. Nenhum artigo real foi apagado. **Antes de
  rodar a ingestão em produção com o padrão 30, decidir: os 20 artigos
  >30 dias serão apagados na primeira rodada.**
- Testes: `test/retention.test.ts` (9 testes, inclui `DATA_RETENTION_DAYS`).

## 5. Sem cartão (requisito 4) ✅ — nenhuma etapa pediu cartão

Nenhuma conta foi criada, nenhum deploy foi feito, nenhum cartão foi
pedido ou usado. O deploy não avançou além da preparação porque criar
as contas (Vercel, Supabase, Render) exige login interativo no
navegador com a conta do usuário — ver §7.

## 6. Avaliação em 30 artigos novos (requisito 5) ✅

Conjunto: `data/eval-30-novos.jsonl` (30 rótulos à mão, 17 relevantes /
13 irrelevantes, **sobreposição zero** com o eval-60 verificada por
título normalizado e por id). Relatório completo em
`ETAPA3-5-LOGS/eval-30-novos.md`, saída real em
`ETAPA3-5-LOGS/eval-30-novos.log`. Coleta via `npm run ingest:once`
(67 inseridos, banco 310 → 377). **Sem `ANTHROPIC_API_KEY`** — avaliação
com regras/mock apenas, nenhuma chamada a LLM real.

| Métrica | eval-60 (originais) | eval-30-novos | |
|---|---|---|---|
| Relevância | 60/60 = **100,0%** | 28/30 = **93,3%** | |
| Categoria (geral) | 58/60 = **96,7%** | 26/30 = **86,7%** | |
| Categoria (só relevantes) | 29/31 = **93,5%** | 13/17 = **76,5%** | |
| Ambíguos (iriam p/ LLM) | 0 | 2 | |

**Houve queda, com erros de tipos novos** (não os da Etapa 2):
- Relevância: 2 falsos negativos, mesmo padrão (score 40 < corte 50) —
  "Breno Sales recebe nova proposta do Arsenal" e "números de Kaio
  César pelo Corinthians": os jogadores não estão na lista de pessoas;
  "vasco" só no trecho (+25) + fonte dedicada (+15) = 40.
- Categoria: 4 erros — os 2 acima arrastados + "Vasco avança por Kaio
  César…" (pred `outros`, rótulo `mercado-da-bola`: "avança por",
  "aguarda acerto", "corre por" não estão nos keywords) e "De férias,
  Robert Renan treina em clube de Brasília" (pred `outros`, rótulo
  `bastidores`: "treina" não casa com a keyword `treino`).
- Na Etapa 2 os erros eram sobre-predição de `jogo` ("sujeito vs.
  ocasião"); aqui é sub-predição para `outros` por vocabulário ausente.
  Os 2 ambíguos do conjunto **não** foram resgatados pelo mock.
- Caveats: amostra de 1 dia; 14 dos 17 relevantes são
  `mercado-da-bola` (sem base/saf/torcida entre os relevantes); 10
  artigos ESPN com trecho vazio. A queda sugere ampliar a lista de
  pessoas e os keywords de mercado/bastidores — trabalho futuro, fora
  desta etapa (não ajustar regras com base nestes 30, para não
  contaminar a avaliação).

## 7. Deploy — NÃO EXECUTADO (requisito 6, parcial) ⚠️

**URLs publicadas: nenhuma.** Lighthouse contra URL publicada: **não
rodado** (não há URL publicada). README atualizado com o passo a passo
de deploy (`docs/DEPLOY.md` + seção Etapa 3.5) e com o que ainda não
foi validado.

**Passo exato que travou:** criar as contas e os projetos no Vercel
(frontend), Supabase (Postgres) e Render (API) e configurar o
cron-job.org. Tudo isso exige login interativo no navegador com a conta
do usuário (GitHub/Google/e-mail + possível 2FA) — um subagente não tem
navegador ao vivo e não pode concluir esse passo. Nenhum provedor pediu
cartão (nenhum chegou a ser acessado); o bloqueio é de **login
interativo**, não de pagamento.

**Para concluir o deploy, falta (na ordem):**
1. Marlon (ou o agente principal, via navegador) cria as contas:
   Vercel Hobby, Supabase Free, Render Free, cron-job.org — todas sem
   cartão — e cria o projeto Supabase Free.
2. No Supabase, copiar a `DATABASE_URL` (pooler, se oferecida); rodar
   migrate + seed (001 e 002) contra ela.
3. No Render, criar o web service a partir do repo (branch
   `etapa-3-5-ambiente-de-teste` ou `main` após merge), com
   `DATABASE_URL`, `INGEST_TOKEN` (gerar um secreto, nunca no repo) e
   `DATA_RETENTION_DAYS=30`; verificar `GET /health`.
4. No Vercel, importar o repo (Root Directory `app`, Framework Vite),
   `VITE_API_URL` = URL pública da API, deploy.
5. No cron-job.org, criar o job `POST https://<api>/ingest` com header
   de token, a cada 10 min.
6. Rodar a ingestão no ambiente, conferir contagem de artigos, abrir o
   app no celular e rodar o Lighthouse contra a URL publicada.

## 8. Testes e builds (verificados pelo coordenador)

- Backend: **117/117 testes, 14 arquivos** (101 da Etapa 3 + 16 novos:
  7 de token + 9 de retenção), `npm run build` exit 0 — re-rodado pelo
  coordenador em 2026-12-08 ~18:46 -03.
- Frontend: **30/30 testes, 7 arquivos**, build OK (precache 6 entries,
  244,47 KiB) — re-rodado pelo coordenador.
- Correção no caminho (backend): a primeira versão do SQL da retenção
  gerava `article_id id IN (...)` (erro de sintaxe, pego pela execução
  real); a transação fez rollback e nada foi apagado. Corrigido para
  `article_id IN (SELECT ...)` + teste que valida o formato do SQL.

## 9. Divergência verificada e registrada

O implementador do backend relatou que o `.env` apontaria para
`localhost:54322`, onde o role `vasco` não existe. **Verificação do
coordenador em 2026-12-08 ~18:46 -03: o `.env` aponta para
`localhost:5432`** (host/porta extraídos por parsing, sem expor a
senha). A alegação da porta 54322 **não se reproduziu** — pode ter sido
um `.env` transitório durante os testes do implementador. Antes de
reiniciar o servidor, re-confirmar a `DATABASE_URL` do `.env`. O
servidor ao vivo atual roda com override explícito para 5432 + token
descartável + `DATA_RETENTION_DAYS=365`; ao reiniciá-lo, gerar novo
token e decidir o corte de retenção (ver §4).

## 10. Riscos e pendências

- Deploy online pendente de login interativo do usuário (§7) — é o
  único bloqueio para as URLs.
- Retenção padrão 30 dias apagará 20 artigos reais >30 dias na
  primeira ingestão em produção — decidir antes (§4).
- Render Free: margem de 6h no mês de 31 dias; 2 serviços acordados
  NÃO cabem nas 750h (§3).
- Render Free Postgres expira em 30 dias e é apagado — por isso o banco
  é Supabase, não Render.
- `docker build` / `docker compose up` nunca validados (sem Docker na VM).
- LLM real não validado (sem chave); avaliação dos 60 com LLM real
  continua pendente.
- Queda de acurácia nos 30 novos (§6) — ampliar pessoas/keywords é
  trabalho futuro, sem contaminar a avaliação.
- Fontes inativas herdadas: GE, Lance!, UOL, Gazeta e YouTube.
