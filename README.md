# Vasco365

Portal independente e não oficial de notícias, vídeos e redes do Vasco da Gama, no ar em [vasco365.vercel.app](https://vasco365.vercel.app): feed único, rápido e limpo, com ingestão a cada 10 minutos, matéria completa e aba de vídeos.

> **Aviso:** este projeto **não é oficial** e não tem vínculo com o Club de Regatas Vasco da Gama. Não usamos o escudo nem marcas oficiais de forma que sugira vínculo. Exibimos título, trecho curto, miniatura e link para a fonte original, conforme a [Política Editorial](docs/POLITICA-EDITORIAL.md).

## Status

- Fundação, inteligência e app (PWA) construídos: ingestão RSS/YouTube a cada 10 min, relevância e categorias por regras (com LLM opcional para casos ambíguos), clusters por fato, feed, busca, favoritos e modo offline.
- Vídeos de canais verificados, política editorial com retirada imediata (takedown) e endpoints do Bolão.
- O diário detalhado de cada etapa, com verificações e pendências da época, está em [docs/HISTORICO.md](docs/HISTORICO.md).

## Stack

- TypeScript · Node 20+ · Fastify · PostgreSQL · Redis (opcional, com fallback para memória)
- App (PWA): React · Vite · TypeScript · Workbox
- Ingestão RSS e YouTube Data API · testes com Vitest · Docker

## Documentação

Índice completo em [docs/README.md](docs/README.md).

- [Decisões](docs/DECISOES.md) — registro de decisões do projeto
- [Deploy](docs/DEPLOY.md) — passo a passo de publicação e operação
- [FAQ](docs/FAQ.md) — perguntas e respostas do site
- [Política Editorial](docs/POLITICA-EDITORIAL.md) — regras de republicação e retirada
- [Regulamento](docs/REGULAMENTO.md) — regulamento do Bolão
- [Histórico de construção](docs/HISTORICO.md) — diário completo das etapas

## Como rodar

Com Docker (recomendado):

```bash
cp .env.example .env   # ajuste YOUTUBE_API_KEY se tiver
docker compose up --build
# API em http://localhost:3000
```

Sem Docker (Node 20+, PostgreSQL 16, Redis 7 opcional):

```bash
cp .env.example .env
npm install
npm run migrate
npm run seed
npm run dev          # API em http://localhost:3000
npm run worker       # em outro terminal: ingestão a cada 10 min
```

Testes: `npm test` (Vitest). App: `cd app && npm install && npm run dev`.

## Estrutura

- `app/` — front-end (PWA React + Vite)
- `src/` — backend (API Fastify, ingestão, inteligência)
- `config/` — fontes, canais, relevância, categorias e limites
- `db/` — migrations do PostgreSQL
- `docs/` — documentação do projeto
- `scripts/` — utilitários de verificação e operação
