// Policy-reader eval: runs the app's own reader (lib/policy-terms.ts askTerms, then the quote guard in
// lib/policy-terms-core.ts) on every case in data/fixtures/policy-terms.json, k times per model,
// scored by scripts/policy-terms-score.mts (pass^k).
// Run: npm run eval-terms -- claude-haiku-5-5:low claude-sonnet-5:high --runs=3 [case-id ...]
// Calls the Anthropic API directly (ANTHROPIC_API_KEY). Curated, fetched and synthetic texts; not user research.

import { mkdir, readFile, writeFile } from "node:fs/promises";

// Evals measure fresh answers run after run, so the disk cache (lib/disk-cache.ts) is off.
process.env.DISK_CACHE = "0";
import { askTerms, type TermsModel } from "../lib/policy-terms.ts";
import { acceptTerms } from "../lib/policy-terms-core.ts";
import { passK } from "./pass-k.mts";
import { scoreTerms, type TermsCase } from "./policy-terms-score.mts";

const args = process.argv.slice(2);
const runs = Number(args.find((a) => a.startsWith("--runs="))?.slice(7) ?? 3);
const models: TermsModel[] = args.filter((a) => !a.startsWith("--") && a.includes("claude")).map((a) => {
  const [model, effort] = a.split(":");
  return { model, effort: effort as TermsModel["effort"] };
});
const only = args.filter((a) => !a.startsWith("--") && !a.includes("claude"));
if (models.length === 0) throw new Error("Name at least one model, e.g. claude-haiku-5-5:low");

const fixtures = JSON.parse(await readFile(new URL("../data/fixtures/policy-terms.json", import.meta.url), "utf8"));
const cases: TermsCase[] = fixtures.cases.filter((c: TermsCase) => only.length === 0 || only.includes(c.id));
const label = (m: TermsModel) => (m.effort ? `${m.model}:${m.effort}` : m.model);

type Row = { model: string; caseId: string; run: number; findings: { severity: string; problem: string }[]; terms: unknown; ms: number; in: number; out: number; error?: string };
const rows: Row[] = [];
const jobs = models.flatMap((m) => cases.flatMap((c) => Array.from({ length: runs }, (_, run) => ({ m, c, run }))));

await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) {
      const { m, c, run } = j;
      const t0 = Date.now();
      try {
        const { answer, usage } = await askTerms(c.text, m);
        const terms = acceptTerms(answer, c.text);
        rows.push({ model: label(m), caseId: c.id, run, findings: scoreTerms(c, terms), terms, ms: Date.now() - t0, in: usage.input_tokens, out: usage.output_tokens });
      } catch (err) {
        rows.push({ model: label(m), caseId: c.id, run, findings: [{ severity: "critical", problem: "error" }], terms: null, ms: Date.now() - t0, in: 0, out: 0, error: (err as Error).message });
      }
    }
  }),
);

for (const m of models.map(label)) {
  const mine = rows.filter((r) => r.model === m);
  const bad = (r: Row) => r.findings.some((f) => f.severity !== "minor");
  const k = passK(mine.map((r) => ({ caseId: r.caseId, ok: !bad(r), critical: r.findings.filter((f) => f.severity === "critical").map((f) => f.problem) })));
  const count = (s: string) => new Set(mine.filter((r) => r.findings.some((f) => f.severity === s)).map((r) => r.caseId)).size;
  const avg = mine.reduce((s, r) => s + r.ms, 0) / mine.length / 1000;
  const tokIn = mine.reduce((s, r) => s + r.in, 0), tokOut = mine.reduce((s, r) => s + r.out, 0);
  console.log(`\n${m}: pass^${k.k} ${k.passAll}/${k.cases}, cases with critical ${count("critical")}, major ${count("major")}, minor ${count("minor")}, avg ${avg.toFixed(1)}s, tokens ${tokIn} in / ${tokOut} out over ${mine.length} calls`);
  for (const r of mine.filter((x) => x.findings.length).sort((a, b) => a.caseId.localeCompare(b.caseId) || a.run - b.run)) {
    for (const f of r.findings) console.log(`  ${f.severity.toUpperCase()} ${r.caseId} #${r.run + 1}: ${r.error ?? f.problem}`);
  }
}

await mkdir(new URL("../data/eval/", import.meta.url), { recursive: true });
const out = new URL(`../data/eval/terms-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
await writeFile(out, JSON.stringify({ models: models.map(label), runs, rows }, null, 2) + "\n");
console.log(`\nSaved ${out.pathname}`);
