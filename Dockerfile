# Dockerfile do Vasco News (backend: API + worker, mesma imagem, CMD diferente).
#
# CORREÇÃO (Etapa 3.5): a versão anterior fazia `npm ci --omit=dev` e depois
# `npm run build` — mas o build usa o `tsc`, que é devDependency, então o
# build falharia dentro da imagem. Agora é multi-stage: a etapa `build`
# instala TODAS as dependências (incl. dev) e compila; a etapa `runtime`
# leva só as dependências de produção + o `dist/` compilado.
# NÃO VALIDADO com `docker build` nesta VM (não há Docker nela) — validar no
# primeiro deploy ou em máquina com Docker (ver docs/DEPLOY.md).
#
# Uso:
#   API:    docker run -e DATABASE_URL=... -p 3000:3000 vasco-news
#           (CMD padrão: node dist/server.js)
#   Worker: docker run -e DATABASE_URL=... vasco-news node dist/worker.js
#   Migrate+seed (uma vez, no deploy): node dist/migrate.js && node dist/seed.js

# ---- build ----
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- runtime ----
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# Arquivos de configuração lidos em runtime (fontes, categorias, relevância).
COPY config ./config
EXPOSE 3000
CMD ["node", "dist/server.js"]
