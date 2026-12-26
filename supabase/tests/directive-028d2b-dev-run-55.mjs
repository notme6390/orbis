#!/usr/bin/env node
// Directive 028D.2B ORB-238: strict target guard for the existing
// 55-check regression. Refuses every target except orbis-dev
// BEFORE any network request, authentication attempt or database write,
// then runs the unmodified acceptance-live.mjs suite in-process.
const ALLOWED = 'https://xqpnndiyueowuklpwjil.supabase.co'; // orbis-dev
if (process.env.SUPABASE_URL !== ALLOWED) {
  console.error(`REFUSED target ${process.env.SUPABASE_URL ?? '(unset)'}; only ${ALLOWED}`);
  process.exit(2);
}
if (!process.env.SUPABASE_PUBLISHABLE_KEY) { console.error('Set SUPABASE_PUBLISHABLE_KEY'); process.exit(2); }
console.log(`Target guard OK: ${ALLOWED} (orbis-dev only)`);
await import('./acceptance-live.mjs');
