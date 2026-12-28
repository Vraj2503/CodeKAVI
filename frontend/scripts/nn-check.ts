/**
 * Compares records with PyTorch's answers, from the command line:
 *
 *   npx vite-node scripts/nn-check.ts RECORD.json ANSWERS.json [RECORD ANSWERS ...]
 *
 * Records come from `python -m rune.nn.bench`, answers from
 * backend/rune/nn/bench/pytorch_answers.py.
 */
import { readFileSync } from "node:fs";
import { compare, missingInputs } from "../lib/nn/compare";
import { evaluate } from "../lib/nn/engine";

const SHOWN = Number(process.env.SHOWN ?? 6); // problems listed for each check
const files = process.argv.slice(2);
for (let i = 0; i + 1 < files.length; i += 2) {
  const [record, answers] = files.slice(i, i + 2).map((f) => JSON.parse(readFileSync(f, "utf8")));
  const supplied = missingInputs(record, answers);
  const checks = compare(evaluate(record, supplied), answers);
  const wrong = checks.filter((c) => c.problems.length);
  console.log(`\n${record.id}: ${wrong.length ? `DIFFERS from PyTorch in ${wrong.length} of ${checks.length} checks` : "matches PyTorch in everything"}`);
  if (Object.keys(supplied).length) console.log(`  (given, since the code doesn't say: ${JSON.stringify(supplied)})`);
  for (const c of checks) {
    const count = (n: number) => n.toLocaleString("en-US");
    console.log(`  ${c.problems.length ? "✗" : "✓"} ${c.what}: ${count(c.matched)} of ${count(c.expected)}`);
    for (const problem of c.problems.slice(0, SHOWN)) console.log(`      ${problem}`);
    if (c.problems.length > SHOWN) console.log(`      … and ${c.problems.length - SHOWN} more`);
  }
}
