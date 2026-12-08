# ETAPA 3.5 — Ambiente de teste online: PREPARAÇÃO (2026-12-08)

> **Status: PREPARAÇÃO CONCLUÍDA. NADA FOI PUBLICADO.** Nenhuma conta criada,
> nenhum deploy feito, nenhum cartão colocado, nenhum segredo enviado a
> provedor algum. Branch local `etapa-3-5-ambiente-de-teste`, sem push e sem
> PR nesta fase, por ordem da tarefa.

## 1. Ponto de partida (verificado)

- `git ls-remote` + `git fetch` em 2026-12-08 ~18:34 -03:
  `main = 419b43f00919caaa68ea7127efc90dc155692566`
  ("Merge pull request #3 from mfreitasr03-sys/etapa-3-app") — idêntico ao
  informado. Branch `etapa-3-5-ambiente-de-teste` criada a partir dele.
- Arquivos confirmados na branch: `app/`, `app/package.json`,
  `app/src/App.tsx`, `src/server.ts`, `db/migrations/001_init.sql`,
  `db/migrations/002_intelligence.sql`, `docker-compose.yml`, `README.md`.
- O estado sujo local da Etapa 3 (branch `etapa-3-app`, HEAD 5009ba2, com
  `app/` e logs não commitados) foi preservado em
  `/tmp/vasco-etapa3-backup.tar` antes do checkout limpo; o conteúdo
  conferido é o mesmo que já estava na main mergeada.

## 2. O que foi preparado (arquivos)

| Arquivo | O que é |
|---|---|
| `Dockerfile` (alterado) | Multi-stage. **Correção:** a versão anterior fazia `npm ci --omit=dev` e depois `npm run build`, mas o `tsc` é devDependency — o build falharia dentro da imagem. Agora: etapa `build` instala tudo e compila; etapa `runtime` leva só prod + `dist/` + `config/`. **Não validado com `docker build`** (sem Docker nesta VM) — validar no primeiro deploy. |
| `.dockerignore` (novo) | Fora `node_modules`, `dist`, `.env`, logs e dados do contexto do build. |
| `render.yaml` (novo) | Blueprint Render: API (web, Docker) + worker (Docker, outro CMD). Com aviso de que o free não serve para o worker. |
| `fly.toml` (novo) | Fly.io: processos `api` + `worker` na mesma imagem, região `iad` (a mais barata; `gru` poderia estourar os US$ 5 do Free). Nome `vasco-news-api` é placeholder — trocar se já estiver em uso. |
| `app/vercel.json` (novo) | Headers do service worker no Vercel (`sw.js` sem cache). |
| `.env.example` (alterado) | Só comentário: em produção a `DATABASE_URL` é do Postgres gerenciado e as chaves vão por variável de ambiente do provedor. Nenhum valor real. |
| `docs/DEPLOY.md` (novo) | Arquitetura, variáveis, arquivos, preços verificados, recomendação, passo a passo e o que não foi validado. |
| `README.md` (alterado) | Seção "Etapa 3.5 — Ambiente de teste online (em preparação)". |
| `ETAPA3-5-PREPARACAO.md` (este arquivo) | Checklist e plano de deploy. |
| `ETAPA3-5-LOGS/` | Logs reais de testes/builds (só preparação — nenhum log de deploy, porque não houve deploy). |

## 3. Preços verificados (pesquisa de 2026-12-08, páginas oficiais)

Uso de teste: poucas dezenas de acessos/dia, ingestão a cada 10 min,
~300–400 artigos no banco. Detalhes e fontes em `docs/DEPLOY.md`.

| Parte | Provedor / plano | Custo | Cartão p/ free? | Limite crítico |
|---|---|---|---|---|
| Frontend PWA | Vercel Hobby | US$ 0 | Não | Só uso pessoal não comercial; 100 GB/mês, 1M req. |
| API + worker (2× 256 MB, iad) | Fly.io Free (US$ 5 de uso) | US$ 0 faturado (US$ 4,38 de uso) | **Sim, p/ os US$ 5/mês** | Ao estourar US$ 5, migra p/ Pay As You Go e o mês inteiro é cobrado desde o 1º centavo |
| Postgres | Supabase Free | US$ 0 | Não | 500 MB; pausa após 1 semana sem atividade (a ingestão a cada 10 min impede) |
| Postgres (alternativa) | Neon Free | US$ 0 | Não | 100 CU-h/mês — ingestão a cada 10 min deixa no limite (~90–108 est.) |
| API (alternativa) | Render Free | US$ 0 | Não | Dorme após 15 min; **sem worker gratuito** |
| API (alternativa) | Railway Free | US$ 0 | Não | US$ 5 de crédito/mês; dorme após 5–10 min; sem cron |

**Recomendação principal: Vercel Hobby + Fly.io Free + Supabase Free =
US$ 0,00/mês faturado.** Único ponto que exige aprovação expressa: o
**cartão cadastrado na Fly.io** (sem ele, o Free da Fly dá só US$ 1 por
7 dias e para as Machines após 5 min — inutilizável). Nenhum dos três
provedores cobra nada nesse desenho, dentro dos limites.

**Alternativa sem cartão em lugar nenhum: Vercel + Supabase + Render Free
= US$ 0,00**, mas a API dorme após 15 min e não há worker — o feed só
atualiza quando alguém acorda a API. Ambiente de teste para clicar, não
sempre atualizado.

## 4. Anthropic — verificação (2026-12-08)

- `env | grep -i anthropic` → **ausente no ambiente**.
- `.env` local: 0 ocorrências de `ANTHROPIC_API_KEY`.
- Conclusão: **sem chave, a avaliação dos 60 artigos com LLM real NÃO pode
  ser rodada nesta etapa.** A avaliação existente (Etapa 2, regras/mock)
  continua válida e deve ser citada: relevância 100%, categoria 96,7%
  (`data/eval-60.jsonl`, `npm run eval -- --mode mock`). Para rodar com o
  LLM real: definir `ANTHROPIC_API_KEY` e rodar
  `npm run classify -- --llm anthropic --limit 20` (ou a avaliação com
  `--mode anthropic`, se disponível no `eval.ts`).

## 5. Testes e builds locais (saídas reais em ETAPA3-5-LOGS/)

- Backend: `npm test` → **101/101** (12 arquivos), `npm run build` → OK
  (`backend-test.log`, `backend-build.log`).
- Frontend: `npm test` → **30/30** (7 arquivos), `npm run build` → OK,
  JS 241,20 kB (gzip 74,89 kB) (`app-test.log`, `app-build.log`).
- Incidente resolvido durante a preparação: a primeira rodada do teste do
  app falhou com `ERR_MODULE_NOT_FOUND: Cannot find package
  '@vitejs/plugin-react'` porque `app/node_modules` não existia mais no
  checkout limpo da branch (a pasta era gitignored e foi removida junto
  com o estado sujo da Etapa 3). Correção: `npm ci` em `app/` (429
  pacotes, exit 0, `app-install.log`); depois disso, testes e build
  passaram. Não é defeito do código — é dependência local a reinstalar
  após checkout limpo.
- `docker build` / `docker compose up`: **não executados** (sem Docker
  nesta VM). O Dockerfile corrigido foi validado só por revisão + pelo
  `npm run build` local (o passo `tsc` que falharia na imagem antiga).

## 6. Checklist de deploy (a executar SÓ após aprovação da hospedagem)

- [ ] Usuário aprova a hospedagem: **recomendação principal**
  (Vercel + Fly.io + Supabase, US$ 0,00/mês) **ou** a alternativa sem
  cartão (Vercel + Supabase + Render Free, com as limitações).
- [ ] Usuário cria as contas (as contas são dele):
  - [ ] Vercel (sem cartão) — importar o repo, Root Directory `app`,
        Framework Vite, `VITE_API_URL` = URL pública da API (definir
        antes do build).
  - [ ] Supabase (sem cartão) — criar projeto Free, copiar a
        `DATABASE_URL` (usar a URL com pooler, se oferecida).
  - [ ] Fly.io (**com cartão — só com aprovação expressa**) — `fly auth`,
        `fly launch`/`fly deploy` com `fly.toml`, `fly secrets set
        DATABASE_URL=...` (e `YOUTUBE_API_KEY` / `ANTHROPIC_API_KEY` só
        se o usuário fornecer).
- [ ] Merge da branch `etapa-3-5-ambiente-de-teste` na `main` (PR, após
      revisão) — ou deploy direto desta branch, conforme decisão do usuário.
- [ ] Deploy da API + worker (Fly.io): verificar `GET /health`.
- [ ] Rodar migrate + seed uma vez no ambiente (`node dist/migrate.js &&
      node dist/seed.js` — já no CMD da API no `fly.toml`; confirmar que
      rodou).
- [ ] Rodar a ingestão no ambiente e conferir
      `SELECT COUNT(*) FROM articles` antes/depois + `/ingestion/status`.
- [ ] Deploy do frontend no Vercel e abrir a URL no celular.
- [ ] Lighthouse contra a URL publicada (real, não simulado local).
- [ ] Registrar URLs públicas e resultados em `ETAPA3-5-VERIFICACAO.md`.

## 7. URLs que serão geradas (ainda não existem — placeholders)

- App (Vercel): `https://vasco-news-???.vercel.app` (o subdomínio exato só
  existe após o deploy; o nome do projeto será definido na importação).
- API (Fly.io): `https://vasco-news-api.fly.dev` (se o nome `vasco-news-api`
  estiver livre; senão, outro nome a definir no deploy).
- Banco (Supabase): host `db.<ref>.supabase.co` (só existe após criar o
  projeto; a `DATABASE_URL` nunca vai para o repositório).

## 8. O que falta para publicar

1. **Decisão do usuário sobre a hospedagem** (pergunta na §9).
2. Contas nos provedores escolhidos (criadas pelo usuário; a Fly.io exige
   cartão — aprovação expressa separada).
3. Merge da branch de preparação (PR) ou deploy direto dela.
4. `DATABASE_URL` do Supabase/Neon e `VITE_API_URL` da API publicada.
5. (Opcional) `ANTHROPIC_API_KEY`, se o usuário quiser validar o LLM real
   e rodar a avaliação dos 60 artigos com o modelo.

## 9. Pergunta objetiva para o usuário

**Aprova a hospedagem recomendada — Vercel Hobby (frontend, US$ 0) +
Fly.io Free (API + worker, US$ 0 faturado, US$ 4,38 de US$ 5 de uso) +
Supabase Free (Postgres, US$ 0), total US$ 0,00/mês — incluindo cadastrar
o cartão na Fly.io (só como garantia do plano Free, sem cobrança nesse
uso), ou prefere a alternativa sem cartão em lugar nenhum (Vercel +
Supabase + Render Free, com a API dormindo após 15 min e sem ingestão
automática 24/7)?**
