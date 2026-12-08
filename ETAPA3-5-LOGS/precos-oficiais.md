# Preços oficiais — re-verificação (Etapa 3.5 — DEPLOY)

- **Projeto:** Vasco News (`~/workspace/projects/vasco-news/`, branch `etapa-3-5-ambiente-de-teste`)
- **Data/hora da consulta:** 2026-12-08, entre 18:34 e 18:40 -03 (21:34–21:40 UTC; carimbos de rastreamento das próprias páginas)
- **Método:** leitura direta das páginas oficiais (`browser.open`); a página de preços da Supabase é JS e devolveu só o FAQ, por isso os números do plano Free foram confirmados no espelho oficial de conteúdo `supabase.com/llms-full.txt` (mesma fonte usada na preparação anterior). Nenhum número abaixo foi copiado da preparação anterior sem re-confirmação — onde a re-confirmação não foi possível, está escrito "não confirmado".
- **Uso de referência do Vasco News (de `docs/DEPLOY.md`):** poucas dezenas de acessos/dia, ingestão a cada 10 min, ~300–400 artigos no banco, frontend PWA estático.

## 1. Vercel — plano Hobby: US$ 0/mês

- **Links oficiais:** https://vercel.com/pricing — https://vercel.com/docs/plans/hobby — https://vercel.com/docs/limits/fair-use-guidelines
- **Consultados em:** 2026-12-08 ~18:34 -03 (páginas rastreadas às 21:34–21:35 UTC; doc Hobby com `last_updated: 2026-11-12`)
- **Trechos relevantes (fiéis):**
  - "The Hobby plan is **free** and includes a generous set of features on a **per month** basis" (`/docs/plans/hobby`).
  - "Our Hobby plan is free and a great way to get started." (FAQ em `/pricing`).
  - Limites incluídos no Hobby (tabela oficial `/docs/plans/hobby`): Fast Data Transfer — primeiros 100 GB; CDN Requests — primeiro 1.000.000; Function Invocations — primeiro 1.000.000; Active CPU — 4 CPU-hrs; Provisioned Memory — 360 GB-hrs; Image Transformations — primeiras 5.000; Web Analytics — 50.000 eventos/mês.
  - Comparativo Hobby × Pro (mesma página): 200 projetos; duração máxima de Function 300 s (5 min); 100 deploys/dia; 50 domínios por projeto; Runtime Logs — 1 hora de logs.
  - Ao estourar: "if you exceed your usage limits on the Hobby plan, you will have to wait until 30 days have passed before you can use the feature again" (`/docs/plans/hobby`); e "Vercel can pause a Hobby team that exceeds its included usage limits" (`/limits/fair-use-guidelines`). No Hobby não há compra avulsa de uso ("If you have a free Hobby account, you are limited to the usage caps and cannot purchase additional usage" — FAQ `/pricing`).
  - Próxima faixa: Pro — US$ 20 por usuário/mês (assentos de desenvolvedor), com US$ 20 de crédito de uso incluído ("Pro plans have a $20 included credit to use across resources" — FAQ `/pricing`).
- **Cartão:** não há exigência de cartão para o Hobby nas páginas consultadas; o cartão só aparece no fluxo de upgrade para o Pro ("Enter your card details" — passo 5 do upgrade em `/docs/plans/hobby`).
- **Não confirmado nesta consulta:** a restrição de "uso pessoal não comercial" citada na preparação anterior — a página de fair use consultada hoje trouxe as seções "Examples of fair use" / "Never fair use" sem conteúdo extraível; não re-afirmo essa restrição como verificada hoje.
- **Veredito:** ✅ serve para o PWA estático em teste — 100 GB e 1M de requisições são folgados para o uso previsto.

## 2. Supabase — plano Free: US$ 0/mês

- **Links oficiais:** https://supabase.com/pricing (página JS — o fetch devolveu só o FAQ) e o espelho oficial de conteúdo https://supabase.com/llms-full.txt
- **Consultados em:** 2026-12-08 ~18:34–18:35 -03 (páginas rastreadas às 21:34–21:35 UTC)
- **Trechos relevantes (fiéis, de `llms-full.txt`):**
  - "Free: $0/month, including 500 MB database size. Free projects are paused after 1 week of inactivity. Limit of 2 active projects."
  - Plano Free: "Unlimited API requests", "50,000 monthly active users", "500 MB database size (Shared CPU • 500 MB RAM)", "5 GB egress", "5 GB cached egress", "1 GB file storage", "Community support", "Note: Free projects are paused after 1 week of inactivity. Limit of 2 active projects."
  - Tabela comparativa: "Database size — 500 MB database size per project included"; "Automatic backups — Not included" (Free); "Pausing — After 1 week of inactivity" (Free) vs. "Never" (Pro/Team); "Edge Function Invocations — 500,000" (Free) vs. "2 million included, then $2 per million" (Pro).
  - FAQ da própria página de preços (`/pricing`): "Our Free Plan gives you 2 free projects, but you can have as many paused projects as you want." e "Can I pause a free project? Yes, you can pause a project at any time."
  - Próxima faixa: Pro a partir de US$ 25/mês, incluindo 8 GB de disco por projeto e US$ 10/mês em créditos de compute; projetos pagos nunca pausam.
- **Cartão:** não confirmado explicitamente nesta consulta (a doc consultada não traz a frase "no credit card required" para o Free; a preparação anterior registrou "a doc oficial só exige cartão nos planos pagos" — não re-verificado hoje).
- **Pausa por inatividade — atenção:** projeto Free pausado fica indisponível até retomada manual no dashboard; a próxima requisição falha, não acorda sozinha. A ingestão a cada 10 min é uma vantagem aqui: atividade constante impede a pausa de 1 semana; o risco só aparece se a ingestão parar por mais de 7 dias.
- **Não confirmado nesta consulta:** retenção de logs de 1 dia no Free (a doc consultada cita 24 horas apenas para Auth Audit Logs; a retenção geral de logs não foi localizada no trecho lido).
- **Veredito:** ✅ melhor encaixe para o banco. 300–400 artigos ocupam poucos MB (muito abaixo dos 500 MB); egress irrisório.

## 3. Render — plano Free (API)

- **Links oficiais:** https://render.com/pricing — https://docs.render.com/free
- **Consultados em:** 2026-12-08 ~18:34 -03 (páginas rastreadas às 21:34 UTC)
- **Trechos relevantes (fiéis, de `docs.render.com/free`):**
  - Sleep: "Render **spins down** a Free web service that goes 15 minutes without receiving any inbound traffic. This includes both HTTP requests and WebSocket messages from existing connections." / "A Free web service spins back *up* whenever it next receives an HTTP request or new WebSocket connection. This process takes about one minute."
  - Horas gratuitas: "Render grants **750 Free instance hours** to each workspace per calendar month:" / "A Free web service consumes these hours as long as it's running (spun-down services don't consume Free instance hours)." / "If you consume all of your Free instance hours during a given month, Render **suspends** all of your Free web services until the start of the next month." / "At the start of each month, your Free instance hours reset to 750 (remaining hours don't roll over)."
  - O que tem plano Free: "With Render's Free compute plans, you can spin up web services, Render Key Value instances, and Render Postgres databases at no charge." (`render.com/pricing`, FAQ "How do free compute plans work?") — ou seja, **background worker e cron job não aparecem entre os tipos com plano Free**.
  - Postgres Free: "Free Render Postgres databases expire 30 days after creation." / "After a Free database expires, you have a grace period of 14 days to upgrade it to a paid compute plan. After the grace period, Render **deletes** the database (along with all of its data)." Limite de 1 GB, sem backups, sem pooling gerenciado; só 1 banco Free ativo por workspace.
  - Outras limitações do web service Free: sem disco persistente, sem SSH/shell, sem escalar além de 1 instância, filesystem efêmero (perdido a cada redeploy, restart ou spin-down), e "Render might restart a Free web service at any time."
  - Ao estourar banda/pipeline sem método de pagamento, os serviços Free são suspensos até o fim do mês.
- **Cartão:** não confirmado explicitamente nesta consulta para instâncias Free (a FAQ de preços menciona uma cobrança de US$ 1 de verificação "after adding a credit card", sem afirmar que o Free exige ou dispensa cartão).
- **Custo honesto mínimo no Render (da preparação anterior, não re-verificado hoje):** API US$ 7 + worker US$ 7 + Postgres US$ 6 ≈ US$ 20/mês — manter como estimativa antiga, não como número re-confirmado.

### Conta das horas da Render — passo a passo (número oficial re-confirmado: 750 h)

1. **Horas gratuitas oficiais:** 750 horas de instância Free por workspace por mês corrido (`docs.render.com/free`, § "Free instance hours", confirmado hoje).
2. **Horas de um mês:** mês de 28 dias (fevereiro, ano não bissexto) = 28 × 24 = **672 h**; mês de 30 dias = 30 × 24 = **720 h**; mês de 31 dias = 31 × 24 = **744 h**.
3. **Consumo de 1 web service acordado 24/7:** 672 h (fev) / 720 h (30 dias) / 744 h (31 dias).
4. **Comparação com as 750 h gratuitas:**
   - Fevereiro (28 dias): 750 − 672 = **78 h de sobra** ✅
   - Mês de 30 dias: 750 − 720 = **30 h de sobra** ✅
   - Mês de 31 dias: 750 − 744 = **6 h de sobra** ✅ (margem mínima)
5. **Efeito do sleep (15 min sem tráfego):** enquanto a instância está dormindo ("spun down"), ela **não consome** as horas gratuitas (fonte oficial, trecho acima). Ou seja, o sleep economiza horas — não gasta. O custo do sleep é latência: ao acordar, a primeira requisição leva ~1 min (a Render exibe uma página de carregamento).
6. **Efeito do ping do agendador a cada 10 min:** cada ping é tráfego de entrada (HTTP), e o temporizador de 15 min é reiniciado a cada requisição recebida. Como 10 min < 15 min, **o ping mantém a instância acordada o tempo todo** — ela nunca chega a dormir. Consequência: o consumo é o integral do passo 3 (672–744 h/mês), sem economia de horas pelo sleep, mas também sem cold start de ~1 min nas requisições reais.
7. **Dois serviços acordados 24/7 (API + worker, o desenho do `render.yaml`/`docs/DEPLOY.md`):** 2 × 720 h = **1.440 h** (mês de 30 dias) e 2 × 744 h = **1.488 h** (mês de 31 dias) — ambos **acima das 750 h** ❌. Além disso, o Render não oferece plano Free para background worker/cron job (só web service, Key Value e Postgres têm Free), então o worker sequer pode existir como serviço Free separado.

### Veredito da conta da Render

- **Para a API sozinha (1 web service Free acordado 24/7 com ping a cada 10 min): COBRE o mês todo** — 720 h (30 dias) e 744 h (31 dias) ficam dentro das 750 h gratuitas oficiais, com sobra de 30 h e 6 h, respectivamente (78 h em fevereiro de 28 dias).
- **Ressalvas que acompanham o "cobre":**
  - A margem é mínima em meses de 31 dias (**só 6 h**): qualquer segundo serviço Free acordado, mesmo que por poucas horas, ou restarts que somem tempo ligado, podem estourar o teto — e, ao estourar, a Render **suspende todos os web services Free até o mês seguinte**.
  - As 750 h são **por workspace, compartilhadas** por todos os serviços Free do workspace — não são 750 h por serviço.
  - O desenho acordado (API + worker de ingestão a cada 10 min) **não cabe no Free da Render**: o worker não tem plano Free e dois serviços acordados precisariam de 1.440–1.488 h/mês. Para manter a ingestão a cada 10 min no Render Free, o worker teria de rodar dentro do próprio processo da API (como já faz o `node-cron` interno) ou a ingestão teria de ser disparada por um endpoint HTTP chamado pelo agendador externo — não como um segundo serviço Render.
  - Se o agendador externo falhar/parar, a API dorme após 15 min: as horas passam a ser economizadas (não consumidas), mas a primeira requisição real volta a levar ~1 min para acordar o serviço.
- **Ajuste proposto (só se o desenho API + worker separado for mantido):** não usar o Render Free para o worker — ou aceitar o desenho com ingestão dentro da API/disparada por endpoint (mantendo 1 único web service Free), ou migrar API + worker para o desenho recomendado em `docs/DEPLOY.md` (Fly.io Free, US$ 5 de uso/mês, com cartão). Aceitar sleep + primeira requisição lenta só faz sentido se o ping for abandonado — e, nesse caso, a ingestão a cada 10 min dentro do worker também morreria junto com o sleep.

## 4. Agendador externo — cron-job.org (recomendado)

- **Links oficiais:** https://cron-job.org/ — https://cron-job.org/en/faq/
- **Consultados em:** 2026-12-08 ~18:40 -03 (páginas rastreadas às 21:40 UTC)
- **Trechos relevantes (fiéis):**
  - Página inicial: "Free! Our service is absolutely free and financed entirely by voluntary donations."
  - "Execute up to 60x/hour" / "Jobs can be executed with frequencies up to once per minute."
  - "Custom HTTP requests — Configure the request method, headers and body data of your jobs."
  - FAQ: "How much is the service of cron-job.org? Our service is entirely free of charge."
  - FAQ: "What is the minimum execution interval for cronjobs? Every cronjob can be executed up to 60 times an hour, i.e. every minute."
  - FAQ: "How many cronjobs can I create? We do not limit the number of cronjobs per account, but we expect fair usage of our services."
  - FAQ: "Can I use cron-job.org to send POST/PUT/HEAD/... requests? Yes, we support almost all HTTP request methods specified in the standard. For methods like POST and PUT you can also specify a request body."
  - FAQ: "How and how long does cron-job.org visit my URLs? cron-job.org visits your URLs at the configured dates/intervals and waits for the URL/script to finish execution. If your URL/script does not finish after 30 seconds, it will timeout and we will close the connection… Our system reads up to 64 KB of the output of your URLs/scripts."
  - FAQ: "How punctual/accurate is cron-job.org…? …we cannot give a promise or a guarantee on punctuality."
  - FAQ: "My cronjob has been deactivated automatically. Why? In some cases we disable your cronjob automatically, e.g. when it subsequently fails more than 25 times…"
- **Plano gratuito:** sim — o serviço inteiro é gratuito, financiado por doações voluntárias; não há plano pago mencionado como condição de uso.
- **Intervalo mínimo:** 1 minuto (60 execuções/hora por job) — **o intervalo de 10 min é suportado** (basta configurar a cada 10 min).
- **Cartão:** nenhuma exigência de cartão aparece nas páginas oficiais; o serviço é declarado "entirely free of charge" e o cadastro é por nome/e-mail/senha (sem etapa de pagamento). (A confirmação de que o formulário de cadastro não tem campo de pagamento veio de fontes de terceiros — ver "Fontes de apoio" —, não da leitura direta do formulário hoje.)
- **Limites a conhecer:** timeout de 30 s por execução; no máximo 64 KB da resposta são lidos; sem garantia de pontualidade; job desativado automaticamente após 25 falhas consecutivas; histórico de só as últimas 50 execuções, retido por 2 dias.
- **Veredito:** ✅ **agendador recomendado.** É um agendador de verdade (método HTTP configurável, headers e body — dá para chamar um endpoint de ingestão via POST, não só "pingar"), gratuito sem cartão, e o intervalo de 10 min está bem dentro do mínimo de 1 min.

## 5. Agendador externo — UptimeRobot (alternativa, não recomendado como agendador)

- **Link oficial:** https://uptimerobot.com/pricing/
- **Consultado em:** 2026-12-08 ~18:40 -03 (página rastreada às 21:40 UTC)
- **Trechos relevantes (fiéis):**
  - Plano Free: "$ 0 /month" / "Good for personal and commercial projects. No credit card required!" / "50 monitors" / "5 min. monitoring interval" / "HTTP, port & ping monitor" / "Keyword monitor" / "API monitoring".
  - Tabela comparativa: "Monitoring interval — 5 minutes" (Free) vs. "60 seconds" (Solo, US$ 12/mês) vs. "30 seconds" (Team) vs. "15 seconds" (Scale).
  - FAQ: "Free includes 5-minute intervals and basic status pages."
- **Plano gratuito:** sim, US$ 0/mês, **sem cartão** (declarado explicitamente na página oficial).
- **Intervalo mínimo:** 5 min no plano Free — **o intervalo de 10 min é suportado** (o mínimo é 5 min, então 10 min é configurável; e um ping a cada 5 min também manteria a Render acordada).
- **Por que não é o recomendado:** o UptimeRobot é um **monitor** (verifica se a URL responde e alerta quando cai), não um agendador de jobs — não dispara POST com body para acionar ingestão nem executa tarefas. Serve como keep-alive (ping) e como monitor de disponibilidade, mas não como o agendador da ingestão a cada 10 min.
- **Veredito:** ⚠️ válido como **fallback/keep-alive** e como monitor gratuito, mas não como agendador principal.

## Resumo

| Item | Veredito |
|---|---|
| Vercel Hobby | ✅ US$ 0/mês — confirmado hoje (100 GB, 1M req. CDN, 200 projetos, 100 deploys/dia) |
| Supabase Free | ✅ US$ 0/mês — confirmado hoje via `llms-full.txt` oficial (500 MB, 50k MAU, 5 GB egress, 2 projetos, pausa após 1 semana sem atividade) |
| Render Free — 1 API acordada 24/7 com ping a cada 10 min | ✅ **COBRE** — 720 h (30 dias) / 744 h (31 dias) ≤ 750 h gratuitas oficiais; sobra de 30 h / 6 h |
| Render Free — API + worker como 2 serviços | ❌ **NÃO COBRE** — 1.440–1.488 h/mês > 750 h; e o worker nem tem plano Free no Render |
| Agendador recomendado | ✅ **cron-job.org** — gratuito, sem cartão, intervalo mínimo de 1 min (10 min suportado), POST com body |
| Agendador alternativo | ⚠️ UptimeRobot Free — US$ 0, sem cartão, intervalo mínimo de 5 min (10 min suportado), mas é monitor, não agendador |

## Fontes oficiais usadas

1. https://vercel.com/pricing
2. https://vercel.com/docs/plans/hobby
3. https://vercel.com/docs/limits/fair-use-guidelines
4. https://supabase.com/pricing
5. https://supabase.com/llms-full.txt
6. https://render.com/pricing
7. https://docs.render.com/free
8. https://cron-job.org/
9. https://cron-job.org/en/faq/
10. https://uptimerobot.com/pricing/

## Fontes de apoio (terceiros, só onde a fonte oficial não bastava)

- Supabase Free (corroboração dos números do `llms-full.txt`): https://stacksfree.com/blog/2026-11-14-supabase-only-free-stack-2026/ e https://fastero.com/blog/supabase-pricing (ambos conferidos contra supabase.com em nov/2026).
- cron-job.org sem cartão (o formulário de cadastro não foi aberto hoje): https://fshy.ajam.dev/p/cron-job/ ("email, no card, no phone"; cadastro pede nome, e-mail e senha, sem etapa de pagamento) e https://freetier.co/directory/products/cron-joborg ("no credit card is required to sign up").

## Itens marcados como "não confirmado" nesta re-verificação

- Restrição de uso não comercial do Vercel Hobby (citada na preparação anterior; a página de fair use consultada hoje não trouxe o trecho extraível).
- "Sem cartão" no Supabase Free e no Render Free (não há frase explícita nas páginas oficiais consultadas hoje).
- Retenção de logs de 1 dia no Supabase Free (só foi localizado "Auth Audit Logs — 24 hours").
- Custo mínimo de ~US$ 20/mês no Render pago (API US$ 7 + worker US$ 7 + Postgres US$ 6 — da preparação anterior, não re-verificado hoje).
