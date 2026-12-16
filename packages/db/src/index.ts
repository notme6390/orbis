import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Supabase browser client factory. One shared dedicated ORBIS Supabase project
 * (one Auth pool, one database) serves Money, POS and One; workspace membership
 * + RLS is the security boundary, not the deployment.
 * Returns null when env vars are absent → apps run in labelled demo/local mode.
 * Never put a service-role key in NEXT_PUBLIC_* variables.
 */
export function supabaseBrowserClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return null;
  return createBrowserClient(url, anon) as unknown as SupabaseClient;
}
export const isSupabaseConfigured = (): boolean =>
  Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);

/** Hand-maintained row types matching supabase/migrations (regenerate with `supabase gen types` once a project exists). */
export interface WorkspaceRow { id: string; type: "personal" | "business"; name: string; currency: string; timezone: string; created_by: string; }
export interface MembershipRow { workspace_id: string; user_id: string; role: string; }
export interface AccountRow { id: string; workspace_id: string; name: string; account_type: string; kind: "asset" | "liability"; currency: string; archived_at: string | null; }
export interface TransactionRow { id: string; workspace_id: string; type: string; category_id: string | null; occurred_on: string; description: string; status: string; idempotency_key: string; }
export interface EntryRow { id: string; transaction_id: string; account_id: string; amount_paise: string; }
