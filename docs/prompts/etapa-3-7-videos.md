# ETAPA 3.7 — ABA DE VÍDEOS (prompt do usuário, 2026-12-08 ~19:47 -03)

Guardado a pedido de Marlon ("Guarde esse prompt para etapa 3.7").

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

## Canais (resolvidos e verificados em 2026-12-09)

Enviados por Marlon (nomes/links) e verificados em múltiplas fontes
independentes — ver `config/youtube.channels.json`:

- Canal do Pedrosa (@canaldopedrosa) — UCYso1FunnN8smnrhdcqpWbQ
- Vasco TV, canal oficial (@vascodagama2108) — UCZD5qcen7lbLPFTjfvdLFcw
- Fanático Vascaíno, Fábio Azevedo (@fanaticovascaino) — UCmfCqii97QZdcQ6d5qyz4GA
- Mario Coelho Vasco (@mariocoelhovasco) — UCUzrTcQHWjvIF_XYTstdlbw

## Notas de implementação (Etapa 3.7, PR em preparação)

- Branch de implementação: `feat-etapa-3-7-videos` (a partir da main atual).
  A branch antiga `etapa-3-7-videos` (só com este prompt, base desatualizada
  da Etapa 3) não foi usada.
- Decisões de desenho e o achado do robots.txt do YouTube estão em
  `docs/DECISOES.md`, seção "Etapa 3.7 — aba de Vídeos (backend)".
- A aba "Vídeos" no app é escopo do chat de front, não desta etapa.
