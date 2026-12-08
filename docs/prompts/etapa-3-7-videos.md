# ETAPA 3.7 — ABA DE VÍDEOS (especificação do usuário, 2026-12-08 ~19:47 -03)

Guardado a pedido de Marlon ("Guarde esse prompt para etapa 3.7").
Especificação movida para o repositório na branch `etapa-3-7-videos`,
criada a partir da main `20c003fd972880b0f08b2823d41c068bec3f3305`
(pós-merge da PR #4 — Etapa 3.5).

Partir da main atual e criar a branch `etapa-3-7-videos`.

## ESCOPO

1. Coleta: RSS de canais do YouTube listados em `config/youtube.channels.json`
   (nome, channel_id, categoria padrão, ativo). Enriquecer com a YouTube Data
   API usando playlistItems/videos (evitar search.list), com controle de cota
   diário configurável. Sem chave, seguir só com o RSS.
2. Dados: tabela `videos` (id do vídeo, canal, título, descrição curta,
   miniatura, duração, data, ao vivo, embed permitido), ligada ao filtro de
   relevância e às categorias existentes.
3. Relevância: reutilizar o classificador das notícias; canais genéricos só
   entram com score acima do corte.
4. API: `GET /videos` (filtros por canal, categoria e ao vivo, paginado) e
   `GET /videos/:id`.
5. App: nova aba "Vídeos" com cards (miniatura, duração, canal, data),
   filtros, selo "Ao vivo" e player com iframe oficial do YouTube. Se o
   embed for bloqueado, abrir no YouTube.

## REGRAS

- Nunca baixar, cortar nem hospedar vídeos; só embed oficial e links.
- Exibir sempre nome do canal e link original.
- Resumo por IA apenas com título e descrição.
- Sem escudo nem logos de terceiros.
- Chave da API só por variável de ambiente.
- Pedir a Marlon a lista de canais e os channel_id. Não inventar nenhum;
  se não tiver certeza de um ID, marcar "verificar".

## ENTREGA

PR com: o que foi feito, como testar, prints, uso estimado de cota por dia,
riscos e uma pergunta para Marlon aprovar. Colar saídas reais e dizer o que
não pôde rodar.

## Notas de contexto (registradas ao guardar o prompt, adaptadas em 2026-12-08)

- Branch `etapa-3-7-videos` parte da main
  `20c003fd972880b0f08b2823d41c068bec3f3305` (merge da PR #4 — Etapa 3.5:
  POST /ingest, retenção, deploy). A 3.7 parte, portanto, já com o código
  da 3.5 incluído; não há conflito de ordem de merge com a 3.5.
- Deploy da 3.5 em andamento em paralelo (tarefa de navegador): API e app
  já publicados; pendentes ingestão manual e redefinição de senha do
  cron-job.org.
- Correções de UX da Fase 2 registradas em FASE2-CORRECOES.md — não fazem
  parte da 3.7 salvo se Marlon pedir.
- Canais do YouTube: AGUARDANDO lista de Marlon (nomes + channel_id).
  Não inventar nenhum channel_id.
