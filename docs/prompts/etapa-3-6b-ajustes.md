# Etapa 3.6b — ajustes de layout (pendências, NÃO implementados na 3.6a)

> Lista de pendências do novo visual, para o próximo PR (3.6b).
> Nada aqui foi implementado na 3.6a. Cada item precisa de decisão do
> Marlon e/ou de verificação no preview do Vercel em aparelho real antes
> de virar código.

## O que a 3.6a entregou (contexto)

- Tokens dourados (#f2a007) sobre preto (#0b0b0c), Oswald nos títulos
  (caixa alta) + Archivo no corpo, via @fontsource (pacote local, sem CDN).
- Hero "Últimas do Gigante" só no Feed; chips em wrap de duas linhas;
  navegação inferior flutuante com item ativo em pílula; cards altos
  (16/10, até 300px) com fallback de textura quando não há imagem;
  rótulo "Ler na fonte".

## Pendências

1. **Hero menor / compacto** — o hero da 3.6a é grande (marca 48px +
   título 30px + subtítulo). Avaliar no celular se ele empurra o
   primeiro card para baixo demais; se sim, compactar (marca menor,
   título menor, menos padding) ou mostrar o hero só no topo do feed.
2. **Altura dos cards** — a 3.6a usa 16/10 com até 300px. Confirmar no
   aparelho se os cards não ficaram altos demais (muito scroll por
   notícia) ou se o corte de 300px prejudica thumbs verticais.
3. **Chips em uma linha com scroll vs duas linhas** — a 3.6a quebrou os
   filtros em duas linhas (wrap). Decidir após uso real: voltar para
   uma linha com scroll horizontal ou manter o wrap (que ocupa mais
   altura no topo do feed).
4. **Ícones de linha no lugar dos emojis da navegação** — correção
   pendente da Fase 2: trocar 📰 🔥 🔍 ☆ ⚙ por ícones de linha (SVG),
   mantendo os mesmos rótulos. Não feito na 3.6a para não misturar
   escopo.
5. **Botão de tema no header vs Config** — hoje o tema pode ser trocado
   no header ("☀ Claro" / "☾ Escuro") e na tela de Config. Decidir se
   o botão fica só num lugar e qual.
6. **Tamanho do aviso de não oficial** — o "Agregador independente ·
   não oficial" aparece no header e no hero do Feed. Avaliar se a
   duplicação polui e se o aviso deve ser menor, ir só para o rodapé
   ou só para o disclaimer.
7. **Pílula ativa da navegação no tema claro** — no tema escuro a aba
   ativa é uma pílula clara (#f5f5f2 com texto preto, como no
   protótipo); no tema claro a 3.6a inverteu (pílula escura #141416).
   Validar no aparelho se a inversão lê bem ou se o ativo claro deve
   ser dourado nos dois temas.
8. **Contraste do dourado em textos pequenos no tema claro** — a 3.6a
   usa dourado escuro (#8a5f00) nos links do tema claro porque o
   #f2a007 sobre branco reprova (~2.1:1). Validar a etiqueta de
   categoria e os links dourados no tema claro em aparelho real.
9. **Peso das fontes no bundle** — os pacotes @fontsource somam
   2.154.051 bytes (646.707 de Oswald + 1.507.344 de Archivo), mas o
   build só embute os woff2 latin dos pesos importados (Oswald
   500/600/700, Archivo 400/500/600/700) via @font-face. O peso exato
   no build NÃO foi medido (sem execução local nesta etapa). Medir no
   build do Vercel e, se pesado, avaliar importar menos pesos.
10. **Skeleton do thumb** — a altura do skeleton subiu para 180px para
    acompanhar os cards mais altos; conferir se casa com a altura real
    dos cards no aparelho.
11. **Verificação visual em aparelho real** — a 3.6a foi feita só via
    API, sem testes, build, Lighthouse ou prints locais. Antes de
    fechar a 3.6b, abrir o preview do Vercel no celular e revisar
    Feed, Em alta, Buscar, Favoritos, Config e detalhe nos dois temas.
