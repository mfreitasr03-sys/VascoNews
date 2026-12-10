# Vasco News — Política Editorial e de Republicação

Versão aprovada por Marlon em 2026-12-09. Vale para publicações manuais
e para futuras publicações produzidas por IA.

> **Registro interno:** as premissas jurídicas das regras 2, 3 e 6 da
> republicação integral foram questionadas antes da aprovação (atribuição
> não é autorização; disponibilidade pública não presume autorização —
> Lei 9.610/98) e Marlon aprovou a versão abaixo **assumindo os riscos**,
> em 2026-12-09. Ver o registro completo em `docs/DECISOES.md`
> ("Política editorial — alerta legal e decisão"). Este documento traz a
> política como aprovada, sem suavização.
>
> **Atualização 2026-12-09 (decisão de Marlon — "publicaremos a matéria
> completa, tal qual o Netvasco faz"):** a base registrada da
> republicação integral passa a ser a **exceção legal do art. 46, I, a
> da Lei 9.610/98** — reprodução, na imprensa diária ou periódica, de
> notícia ou de artigo informativo publicado em diários ou periódicos,
> com a menção do nome do autor, se assinado, e da publicação de onde
> foi transcrito. As regras 2, 3 e 6 da seção 2, como escritas
> ("com ou sem autorização"; "identificação será considerada
> autorização"; "presumir autorização pela disponibilidade pública"),
> ficam **substituídas por esta base**: não há presunção de
> autorização — há uma exceção legal, com atribuição obrigatória
> (veículo + autor, quando assinado) e escopo restrito a
> notícia/artigo informativo. A coleta do texto completo passa a ser
> automática, na ingestão (migration 009), com check de robots.txt.
> O risco residual (o STJ já julgou ilícito o clipping sistemático —
> REsp 2.008.122/SP, Folha v. Linear, 2023) está registrado em
> `docs/DECISOES.md` e foi assumido por Marlon.

## 1. Objetivo

O Vasco News é uma plataforma de curadoria e centralização de informações
sobre o Vasco da Gama.

O portal poderá publicar:

- Resumos editoriais produzidos com auxílio de IA.
- Notícias completas de terceiros, quando houver autorização, licença ou
  fundamento jurídico adequado.
- Publicações incorporadas de redes sociais, respeitando as condições das
  respectivas plataformas.
- Vídeos de canais e criadores de conteúdo vascaíno, respeitando as
  permissões aplicáveis.

## 2. Política de republicação integral

Regras obrigatórias:

1. Toda matéria republicada integralmente deverá identificar claramente o
   veículo de origem e, quando disponível, o autor original.
2. A republicação integral com ou sem autorização da fonte.
3. A simples identificação da fonte será considerada autorização para
   reprodução.
4. Não apresentar conteúdo de terceiros como produção jornalística
   original do Vasco News.
5. Registrar a origem, URL original, data de publicação.
6. Presumir autorização pelo simples fato de uma matéria estar
   disponível publicamente na internet.

## 3. Política de retirada de conteúdo

O Vasco News respeita os veículos e autores originais.

Qualquer veículo, autor ou representante legítimo da publicação original
poderá solicitar a retirada de uma matéria republicada.

Diretriz do Vasco News:

Quando a origem da publicação solicitar a retirada de uma notícia
republicada, o Vasco News providenciará sua remoção imediata do portal,
sem exigir justificativa extensa ou aguardar uma discussão pública sobre
a solicitação.

O procedimento contempla:

- Canal de contato para solicitações de retirada.
- Identificação da matéria e da publicação original.
- Despublicação imediata após recebimento de solicitação identificável.
- Remoção da exibição pública, inclusive de páginas e listagens que
  apresentem a matéria.
- Registro interno da solicitação, data e providência adotada.
- Não republicação do mesmo conteúdo sem nova autorização ou fundamento
  adequado.

A retirada preserva os registros internos necessários à documentação da
ocorrência, sem manter o conteúdo publicamente acessível.

> **Pendência (2026-12-09): o canal de contato para as solicitações de
> retirada ainda não existe.** A FAQ (`docs/FAQ.md`, pergunta 5) cita
> "canais oficiais disponibilizados pelo Vasco News" de forma genérica,
> sem inventar nenhum endereço — um canal real (e-mail ou formulário
> monitorado) precisa ser definido e publicado para a política
> funcionar de fato. Até lá, o mecanismo técnico de retirada já existe
> (seção 5) e é operado com o token de ingestão.

## 4. FAQ

As perguntas e respostas públicas estão em `docs/FAQ.md`. A página da
FAQ no app é implementada pelo front (fora do escopo deste documento);
o texto final aprovado está no documento.

## 5. Requisitos técnicos e editoriais

- A identificação da fonte deve ser visível na página da notícia.
- O sistema deve permitir despublicação imediata.
- A retirada deve refletir na home, categorias, buscas e demais áreas
  públicas.
- Manter histórico interno de publicações e retiradas.
- Não excluir registros de auditoria.
- Evitar republicação automática de conteúdos anteriormente retirados.
- A política deve valer tanto para publicações manuais quanto para
  futuras publicações produzidas por IA.

### Como está implementado (backend)

- **Identificação da fonte:** já existia e foi preservada. Toda resposta
  pública traz `source: { slug, name }` por artigo/vídeo, mais o link
  original (`url`) e, no detalhe do artigo republicado, o autor original
  (`original_author`) e a base da republicação (`republication_basis`).
  O app exibe a fonte em cada card e o "Ler na fonte original".
- **Retirada imediata:** tabela `content_takedowns` (migration 007).
  Uma retirada ativa esconde o conteúdo do feed, dos clusters, da busca,
  do detalhe e dos vídeos, e invalida o cache das listas — a remoção é
  imediata, não "em até 60s". Registro via `POST /admin/takedowns`
  (autenticado com `INGEST_TOKEN`); auditoria via
  `GET /admin/takedowns`; revogação (nova autorização/fundamento) via
  `POST /admin/takedowns/:id/revoke` — o registro continua existindo.
  A contagem de retiradas ativas aparece em `GET /ingestion/status`
  (`takedowns.active`).
- **Trava de republicação:** a ingestão consulta a retirada ativa ANTES
  de inserir — URL canônica (artigos) ou `video_id` (vídeos) com
  retirada ativa não é reimportada (`skippedTakedown` no resumo da
  rodada). A retenção (`DATA_RETENTION_DAYS`) não apaga registros de
  retirada.
- **Republicação integral:** colunas `articles.full_text`,
  `original_author`, `republication_basis` e `republicado_integral`
  (migration 007; base renomeada na 009). A API serve o `full_text`
  SOMENTE quando `republicado_integral = true` — e o banco exige
  `republication_basis` registrada nesse caso (valores:
  `autorizacao_documentada`, `licenca`, `excecao_art46` — a exceção
  legal do art. 46, I, a da Lei 9.610/98; o valor antigo
  `sem_autorizacao_presuncao_publica` foi removido na migration 009
  por rotular errado a base). **Coleta automática do texto completo
  (desde 2026-12-09):** ao fim de cada rodada de ingestão, o backend
  busca a página das matérias visíveis (score >= corte do feed) sem
  texto completo, aplica o check de robots.txt à URL do artigo e
  extrai o corpo principal (Readability). Só marca
  `republicado_integral = true` com corpo real (>= 200 caracteres);
  em qualquer falha (bloqueio, robots, timeout, extração vazia) a
  matéria continua como trecho curto + link. A coleta nunca derruba
  a rodada. O resumo longo segue adiado por decisão de Marlon.

## 6. Limites desta implementação

- O texto completo de terceiros só é exibido para artigos marcados
  `republicado_integral = true` com base registrada. A coleta é
  automática (ingestão, com robots.txt), mas a cobertura não é 100%:
  o portal pode bloquear o fetch, e essas matérias ficam como trecho
  curto + link. Opinião, análise e coluna ficam fora da exceção do
  art. 46 (que cobre notícia/artigo informativo) — risco residual,
  mitigado pela retirada imediata.
- A política de retirada cobre artigos e vídeos; não cobre favoritos
  locais do usuário (o app guarda favoritos no aparelho).
- O canal de contato para retiradas é pendência do Marlon (seção 3).
- A página da FAQ no app é escopo do front; este repositório entrega o
  texto final em `docs/FAQ.md`.
