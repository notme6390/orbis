#!/usr/bin/env node
/**
 * ORB-008: scrub Playwright artifacts before upload from the auth-e2e job.
 *
 * The auth job already runs with trace/screenshot/video OFF (see
 * e2e/auth.spec.ts), so the only artifact uploaded is the JUnit XML.
 * This is defence in depth: it deletes anything that could carry a
 * session (traces, screenshots, videos, error contexts, storageState,
 * the HTML report) and redacts JWT-shaped strings plus the exact
 * generated credential values from the files that remain.
 *
 * Usage: node e2e/scripts/scrub-artifacts.mjs [dir ...]  (default test-results)
 */
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ["test-results"];
const secrets = [
  process.env.E2E_EMAIL,
  process.env.E2E_PASSWORD,
  process.env.E2E_REGISTER_EMAIL,
  process.env.E2E_REGISTER_PASSWORD,
  process.env.E2E_WRONG_PASSWORD,
  process.env.ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY,
].filter((v) => v && v.length >= 8);
const JWT = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
// Only plain-text reports may leave the job; everything else is removed.
const KEEP = /\.(xml|txt|log|md)$/i;

let removed = 0;
let redacted = 0;
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return; // nothing produced (e.g. job skipped) — not an error
  }
  for (const name of entries) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      walk(path);
      continue;
    }
    if (!KEEP.test(name)) {
      rmSync(path, { force: true });
      removed++;
      continue;
    }
    let text = readFileSync(path, "utf8");
    const before = text;
    text = text.replace(JWT, "[redacted-jwt]");
    for (const secret of secrets) text = text.split(secret).join("[redacted]");
    if (text !== before) {
      writeFileSync(path, text);
      redacted++;
    }
  }
}
for (const dir of dirs) walk(dir);
console.log(`Artifact scrub: removed ${removed} non-report file(s), redacted ${redacted} report file(s).`);
