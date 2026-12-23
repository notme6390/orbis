#!/usr/bin/env node
/** Median Lighthouse scores/metrics from verification-artifacts/lighthouse/*.json.
 * Lab (CI runner) measurements only — not field Core Web Vitals, TBT is not INP. */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const dir = "verification-artifacts/lighthouse";
const median = (xs) => { const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null; };
const rows = [];
for (const app of ["money", "pos", "one"]) {
  const files = (await readdir(dir).catch(() => []))
    .filter((f) => f.startsWith(`${app}-run`) && f.endsWith(".json")).sort();
  const runs = [];
  for (const f of files) {
    try { runs.push(JSON.parse(await readFile(path.join(dir, f), "utf8"))); } catch { /* recorded below */ }
  }
  if (!runs.length) { rows.push(`| ${app} | BLOCKED — no Lighthouse JSON produced |`); continue; }
  // Runtime-error runs (e.g. NO_FCP) carry no scores: exclude them from
  // medians instead of silently counting them as 0, and say so.
  const errored = runs.filter((r) => r.runtimeError);
  const valid = runs.filter((r) => !r.runtimeError);
  if (!valid.length) {
    rows.push(`| ${app} | BLOCKED — ${errored.length}/${runs.length} runs runtime error (${errored[0].runtimeError.code}) |`);
    continue;
  }
  runs.length = 0; runs.push(...valid);
  const score = (id) => median(runs.map((r) => Math.round((r.categories?.[id]?.score ?? 0) * 100)));
  const audit = (id) => median(runs.map((r) => r.audits?.[id]?.numericValue ?? NaN).filter(Number.isFinite));
  const kb = (bytes) => bytes == null ? "n/a" : `${Math.round(bytes / 1024)} kB`;
  const jsBytes = median(runs.map((r) =>
    (r.audits?.["network-requests"]?.details?.items || [])
      .filter((i) => i.resourceType === "Script")
      .reduce((sum, i) => sum + (i.transferSize || 0), 0)));
  const requests = median(runs.map((r) =>
    r.audits?.["network-requests"]?.details?.items?.length ?? NaN).filter(Number.isFinite));
  rows.push(`| ${app} | ${runs.length}${errored.length ? ` (+${errored.length} runtime-error excluded)` : ""} | ${score("performance")} | ${score("accessibility")} | ` +
    `${score("best-practices")} | ${Math.round(audit("first-contentful-paint"))}ms | ` +
    `${Math.round(audit("largest-contentful-paint"))}ms | ${(audit("cumulative-layout-shift") ?? 0).toFixed(3)} | ` +
    `${Math.round(audit("total-blocking-time"))}ms | ${kb(jsBytes)} | ${requests} |`);
}
const md = [
  "## Lighthouse (CI runner lab, local production build, demo mode; medians)",
  "",
  "| App | Runs | Perf | A11y | Best practices | FCP | LCP | CLS | TBT | JS transfer | Requests |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows, "",
  "Lab measurements on a GitHub-hosted runner; not real-device or field Core Web Vitals. TBT is not INP.",
].join("\n");
await writeFile(path.join(dir, "summary.md"), md);
console.log(md);
