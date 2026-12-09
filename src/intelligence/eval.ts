// eval.ts — avaliação da Etapa 2 sobre data/eval-60.jsonl (60 artigos reais
// rotulados: relevante ou não + categoria principal).
//
// Modos:
//   rules: só as regras (sem LLM).
//   mock:  regras + MockClient nos casos ambíguos (simula o caminho com LLM;
//          o mock devolve as regras, então mede o pipeline, não um LLM real).
//
// Métricas: acurácia de relevância e de categoria (geral e só entre os
// relevantes verdadeiros). Lista os erros com título para inspeção.
//
// Uso: npm run eval [-- --mode rules|mock]

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIntelligenceConfig } from './config.js';
import { scoreRelevance, isFeedVisible } from './relevance.js';
import { classifyCategories } from './categories.js';
import { MockClient } from '../llm/client.js';

interface EvalRow {
  article_id: string;
  source: string;
  published_date: string;
  title: string;
  excerpt: string;
  relevant: boolean;
  category: string;
}

function loadEval(): EvalRow[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const raw = readFileSync(path.join(root, 'data', 'eval-60.jsonl'), 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EvalRow);
}

async function main(): Promise<void> {
  const mode = process.argv.includes('--mode')
    ? (process.argv[process.argv.indexOf('--mode') + 1] ?? 'rules')
    : 'rules';
  const cfg = loadIntelligenceConfig();
  const rows = loadEval();
  console.log(`eval-60: ${rows.length} artigos (relevantes rotulados: ${rows.filter((r) => r.relevant).length})`);

  // --- modo rules ---
  const rulesPred = rows.map((r) => {
    const rel = scoreRelevance({ title: r.title, excerpt: r.excerpt, sourceSlug: r.source }, cfg.relevance);
    const relevant = isFeedVisible(rel.score, cfg.relevance);
    const cats = classifyCategories(r.title, r.excerpt, relevant, cfg.categories, cfg.squad.squad);
    return { id: r.article_id, relevant, category: cats.primary, score: rel.score, ambiguous: rel.ambiguous };
  });
  report('rules (sem LLM)', rows, rulesPred);

  // --- modo mock ---
  // Espelha o pipeline real: regras primeiro; só os ambíguos vão para o
  // (mock do) LLM. O mock decide por título+trecho, sem o bônus de fonte.
  if (mode === 'mock') {
    const mock = new MockClient(cfg.relevance, cfg.categories);
    const ambiguousRows = rows.filter((r, i) => rulesPred[i].ambiguous);
    const { results } = await mock.classifyBatch(
      ambiguousRows.map((r) => ({ articleId: r.article_id, title: r.title, excerpt: r.excerpt })),
    );
    const mockPred = rows.map((r, i) => {
      const base = rulesPred[i];
      if (!base.ambiguous) return base;
      const res = results.get(r.article_id);
      if (!res) return base;
      return {
        id: r.article_id,
        relevant: res.relevance >= cfg.relevance.feed_cutoff,
        category: res.primaryCategory,
        score: res.relevance,
        ambiguous: false,
      };
    });
    report('mock LLM (regras + MockClient so nos ambiguos)', rows, mockPred);
  }
}

function report(
  label: string,
  rows: EvalRow[],
  pred: Array<{ id: string; relevant: boolean; category: string; score: number; ambiguous: boolean }>,
): void {
  let relOk = 0;
  let catOk = 0;
  let catOkRelevant = 0;
  let relevantTrue = 0;
  const relErrors: string[] = [];
  const catErrors: string[] = [];
  let ambiguousCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const p = pred[i];
    if (p.ambiguous) ambiguousCount++;
    if (p.relevant === row.relevant) relOk++;
    else {
      relErrors.push(
        `  [${p.relevant ? 'FP' : 'FN'}] score=${p.score} "${row.title}" (fonte: ${row.source})`,
      );
    }
    if (p.category === row.category) catOk++;
    else {
      catErrors.push(
        `  pred=${p.category} rotulo=${row.category} "${row.title}"`,
      );
    }
    if (row.relevant) {
      relevantTrue++;
      if (p.category === row.category) catOkRelevant++;
    }
  }
  const n = rows.length;
  console.log(`\n== ${label} ==`);
  console.log(`acuracia relevancia: ${relOk}/${n} = ${(100 * relOk / n).toFixed(1)}%`);
  console.log(`acuracia categoria (geral): ${catOk}/${n} = ${(100 * catOk / n).toFixed(1)}%`);
  console.log(`acuracia categoria (so relevantes verdadeiros): ${catOkRelevant}/${relevantTrue} = ${(100 * catOkRelevant / relevantTrue).toFixed(1)}%`);
  console.log(`ambiguos (iriam para o LLM): ${ambiguousCount}`);
  if (relErrors.length) console.log(`erros de relevancia (${relErrors.length}):\n${relErrors.join('\n')}`);
  if (catErrors.length) console.log(`erros de categoria (${catErrors.length}):\n${catErrors.join('\n')}`);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(JSON.stringify({ msg: 'eval_error', err: String(err) }));
    process.exit(1);
  });
}
