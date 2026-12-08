# Avaliação em 30 artigos novos — Etapa 3.5 (DEPLOY)

**Data da avaliação:** 2026-12-08 ~18:45–19:00 -03 (21:45–22:00 UTC)
**Branch:** `etapa-3-5-ambiente-de-teste`
**Arquivos:** `data/eval-30-novos.jsonl` (rótulos) · `ETAPA3-5-LOGS/eval-30-novos.log` (saída real) · `ETAPA3-5-LOGS/eval-60-baseline.log` (reexecução do eval-60 para comparação)

## 0. Regras/mock apenas — sem LLM real

**Não há `ANTHROPIC_API_KEY` no ambiente nem no `.env`** (verificado: `grep -c ANTHROPIC .env` = 0; `env | grep -i anthropic` vazio). A avaliação foi feita **só com regras e com o MockClient**, exatamente como na Etapa 2. Nenhuma chamada a LLM real foi tentada. O mock devolve as regras, então mede o pipeline, não um LLM real — e, como se vê abaixo, neste conjunto o mock **não resgatou** os casos ambíguos.

## 1. Como os 30 foram coletados

- Banco local: PostgreSQL na porta **5432** (lida do `DATABASE_URL` do `.env`; `pg_isready` responde em 5432 — a porta não-padrão 54322 mencionada no briefing não se aplica a este ambiente). Servidor em `localhost:3000` com health ok.
- Ingestão: `npm run ingest:once` em 2026-12-08 21:40–21:41 UTC — 340 buscados, **67 inseridos** (50 do `vasco-noticias`, 13 da CNN, 2 do Jogada10, 1 do Metrópoles, 1 do Mundo da Bola), 0 erros. Banco foi de 310 para 377 artigos.
- **Amostra estratificada determinística, espelhando o desenho do eval-60** (18 vasco-noticias + 13 outras fontes com "vasco" + 2 ambíguos + 27 sem sinal), em meia escala — todos os artigos mais recentes de cada estrato, todos de **2026-12-08**:
  - **9** do `vasco-noticias` (mais recentes)
  - **7** de outras fontes com "vasco" no título (eram só 7 frescos no banco — todos)
  - **1** ambíguo: nome de jogador sem "vasco" no título (era só 1 fresco — "Robert Renan")
  - **13** sem nenhum sinal (título+trecho sem "vasco", sem nome de elenco, sem "São Januário"/"cruzmaltino" — os 13 mais recentes)
- **Sobreposição com o eval-60: zero.** Verificada por título normalizado (minúsculas, sem acento) e por `article_id`: 0 dos 30 estão nos 60. Atenção: checar só por `id` não bastaria — o banco foi reconstruído após o reinício da VM e 40 dos 377 artigos atuais têm o mesmo título normalizado de artigos do eval-60 (novos UUIDs); esses 40 foram excluídos da seleção.
- **Rotulagem à mão por título+trecho**, mesmo protocolo do eval-60, sem texto completo: relevante (sim/não) + categoria principal (`jogo`, `mercado-da-bola`, `base`, `saf`, `bastidores`, `torcida`, `outros`). Composição rotulada: **17 relevantes / 13 irrelevantes**; entre os relevantes: mercado-da-bola 14, jogo 2, bastidores 1 (nenhum de base, saf ou torcida — 08/12 é janela de mercado, sem jogo do Vasco em andamento).

## 2. Como a avaliação foi rodada

O `src/intelligence/eval.ts` tem o caminho `data/eval-60.jsonl` fixo e não foi alterado (nem o eval-60: `git status` mostra `data/eval-60.jsonl` sem modificação). Rodei um runner temporário em `/tmp/eval30.ts` que importa os **mesmos módulos reais** (`relevance.ts`, `categories.ts`, `MockClient`) e replica fielmente a lógica de relatório do `eval.ts`, apontando para o novo arquivo:

```
npx tsx /tmp/eval30.ts data/eval-30-novos.jsonl eval-30-novos --mode mock
```

A baseline do eval-60 foi reexecutada com o comando original (`npm run eval -- --mode mock`) e reproduziu exatamente os números da Etapa 2.

## 3. Resultados lado a lado

| Métrica | eval-60 (Etapa 2) | eval-30-novos (Etapa 3.5) | Variação |
|---|---|---|---|
| Relevância — regras | **60/60 = 100,0%** | **28/30 = 93,3%** | −6,7 p.p. |
| Relevância — mock | 60/60 = 100,0% | 28/30 = 93,3% | −6,7 p.p. |
| Categoria (geral) — regras | **58/60 = 96,7%** | **26/30 = 86,7%** | −10,0 p.p. |
| Categoria (geral) — mock | 58/60 = 96,7% | 26/30 = 86,7% | −10,0 p.p. |
| Categoria (só relevantes verdadeiros) — regras | **29/31 = 93,5%** | **13/17 = 76,5%** | −17,0 p.p. |
| Categoria (só relevantes verdadeiros) — mock | 29/31 = 93,5% | 13/17 = 76,5% | −17,0 p.p. |
| Ambíguos (iriam para o LLM) | 0 de 60 | **2 de 30** | — |

Regras e mock dão **números idênticos** nos dois conjuntos — esperado por desenho (o mock devolve as regras). A diferença aqui é que o mock **não corrigiu** os 2 ambíguos: sem o bônus de fonte dedicada, ele pontuou os dois em 25 (só "vasco" no trecho), abaixo do corte 50, e manteve os 2 falsos negativos.

## 4. Erros (todos — 2 de relevância, 4 de categoria)

### 4.1 Erros de relevância (2 falsos negativos, idênticos em regras e mock)

| # | Título (fonte) | Score | Previsto | Rótulo |
|---|---|---|---|---|
| 1 | "Breno Sales recebe nova proposta do Arsenal de quase R$ 100 milhões" (`vasco-noticias`) | 40 (regras) / 25 (mock) | irrelevante | **relevante** |
| 2 | "Vale a pena? Veja os números de Kaio César pelo Corinthians" (`vasco-noticias`) | 40 (regras) / 25 (mock) | irrelevante | **relevante** |

Mecanismo comum (confirmado por diagnóstico direto nos módulos): o sujeito não está na lista de pessoas do `config/relevance.json` (Breno Sales é cria da base, não está na lista; Kaio César é alvo de mercado, não elenco) e "vasco" **não está no título** — só no trecho (+25) + fonte dedicada (+15) = **40, abaixo do corte do feed (50)**. Nenhum dos dois é ambíguo por pouco: faltam 10 pontos.

### 4.2 Erros de categoria (4 — os 2 acima + 2 novos)

| # | Título (fonte) | Previsto | Rótulo |
|---|---|---|---|
| 1 | "Breno Sales recebe nova proposta do Arsenal de quase R$ 100 milhões" | outros | mercado-da-bola |
| 2 | "Vale a pena? Veja os números de Kaio César pelo Corinthians" | outros | mercado-da-bola |
| 3 | "Vasco avança por Kaio César e aguarda Al Hilal por acerto; clube também corre por Amuzu, do Grêmio" (`espn-futebol`) | outros | mercado-da-bola |
| 4 | "De férias, Robert Renan treina em clube de Brasília" (`vasco-noticias`) | outros | bastidores |

Os erros 1–2 são **consequência** dos falsos negativos de relevância (artigo irrelevante sempre recebe `outros`). Os erros 3–4 são erros de categoria puros, com relevância correta (scores 70 e 85): em ambos, **nenhuma palavra-chave de categoria casou** (todos os scores de categoria = 0):

- **#3:** o vocabulário de mercado não cobre os verbos da matéria — "avança por", "aguarda … por acerto", "corre por" não estão na lista de `mercado-da-bola` (que tem "proposta", "sondagem", "negociação", "cogitado", "monitora", mas não "avança", "acerto" nem "tratativas" — o trecho do erro #2 também usa "avançou nas tratativas").
- **#4:** "treina" não casa com a palavra-chave `treino` de `bastidores` (substantivo vs. verbo — lacuna de flexão; "férias" também não é palavra-chave de nenhuma categoria).

## 5. Interpretação

**Sim, houve queda — e os erros são de tipos novos, não os da Etapa 2.**

- **Relevância 100% → 93,3%:** na Etapa 2 não houve nenhum erro de relevância e nenhum ambíguo. Aqui há 2 falsos negativos e 2 ambíguos, todos do mesmo padrão novo: **artigo relevante sobre o Vasco em que "vasco" aparece só no trecho e o nome do sujeito não está na lista de pessoas** — o caso "vasco só no trecho + fonte dedicada" soma 40 e fica abaixo do corte 50. Na Etapa 2, os 2 casos difíceis eram o inverso (nome de jogador só no trecho, sem "vasco" — 20 pontos, corretamente irrelevantes). O padrão de falha mudou de lado: antes o risco era falso positivo por nome no trecho; agora é falso negativo por "vasco" só no trecho quando o título não traz o clube nem um nome listado.
- **Categoria 96,7% → 86,7% (geral) e 93,5% → 76,5% (só relevantes):** metade da queda (2 de 4 erros) é arrastada pelos FNs de relevância. A outra metade é vocabulário: os 2 erros da Etapa 2 eram **sobre-predição de `jogo`** ("sujeito vs. ocasião" — despedida e patrocínio lidos como final/semifinal). Aqui não há nenhuma sobre-predição de `jogo`; há **sub-predição para `outros`** por palavras-chave ausentes (verbos de negociação e flexão "treina"/"treino"). São limitações diferentes, e as duas apontam para o mesmo lugar: o LLM real, quando houver chave, é o árbitro natural desses casos — mas, sem chave, os 2 ambíguos de hoje **não seriam resgatados nem pelo caminho com LLM simulado**, porque o mock pontua sem o bônus de fonte.
- **Leitura com cautela:** são 30 artigos de um único dia (08/12), com 14 dos 17 relevantes em `mercado-da-bola` — janela de mercado, sem jogo. A amostra não cobre `base`, `saf` nem `torcida` entre os relevantes, então nada se pode concluir sobre essas categorias. A queda de 17 p.p. na categoria entre relevantes equivale a 4 erros em 17 — amostra pequena, mas os 4 erros têm mecanismos identificados e reproduzíveis (não ruído de rotulagem).
- **Casos-limite de rotulagem (decisões documentadas, não erros):** "André Carrillo deve deixar o Corinthians em 2027" (CNN) foi rotulado **irrelevante** — Carrillo é alvo do Vasco segundo outras matérias do dia, mas o protocolo é título+trecho e este artigo não menciona o Vasco; as regras concordam (score 0). "Vasco tem forte concorrência por Rodrigo Caetano" foi rotulado `mercado-da-bola` (contratação de dirigente) e "Vasco já sabe quando estreia na Copa do Brasil de 2027" e "Vasco tem o 3º melhor ataque histórico da Copa do Brasil" foram rotulados `jogo` — os três acertados pelas regras.

## 6. Limitações desta avaliação

- Sem `ANTHROPIC_API_KEY`: o caminho com LLM real **não foi validado** (mesma pendência da Etapa 2). O modo mock valida o pipeline, não um LLM real.
- Amostra de 1 dia, 30 artigos, concentrada em mercado-da-bola; sem cobertura de base/saf/torcida entre os relevantes.
- 10 dos 30 artigos (ESPN) têm trecho vazio no banco — mesmo comportamento já presente no eval-60 (5 com trecho vazio) — e foram rotulados/ avaliados só pelo título, conforme o protocolo.
