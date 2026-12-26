#!/usr/bin/env node
// Directive 028C.2C.1 ORB-238: strict target guard for the existing
// 55-check regression. Refuses every target except orbis-schema-test
// BEFORE any network request, authentication attempt or database write,
// then runs the unmodified acceptance-live.mjs suite in-process.
const ALLOWED = 'https://ysmspulzmnfmccfrfdnd.supabase.co'; // orbis-schema-test
if (process.env.SUPABASE_URL !== ALLOWED) {
  console.error(`REFUSED target ${process.env.SUPABASE_URL ?? '(unset)'}; only ${ALLOWED}`);
  process.exit(2);
}
if (!process.env.SUPABASE_PUBLISHABLE_KEY) { console.error('Set SUPABASE_PUBLISHABLE_KEY'); process.exit(2); }
console.log(`Target guard OK: ${ALLOWED} (orbis-schema-test only)`);
await import('./acceptance-live.mjs');
