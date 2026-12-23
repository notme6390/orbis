/**
 * SEO / indexing policy for Orbis One (Directive 015C).
 *
 * This app is a single-route workspace: the public demo entrance, the
 * sign-in screen and the signed-in workspace are all the same document
 * at "/". Indexing therefore keys off the deployment mode, not the URL:
 *
 * - Indexable: production build, demo mode (no Supabase configured),
 *   not a preview/test environment. That is the public fictional demo.
 * - noindex: any Supabase-configured deployment (real auth/workspace),
 *   any Vercel preview, any test/preview environment, and local dev.
 *
 * robots.txt deliberately allows crawling in every mode so crawlers can
 * read the noindex directive; it is not an access control. Access is
 * enforced by Supabase Auth + RLS, never by robots or meta tags.
 *
 * Canonical origin defaults to the public demo deployment and can be
 * overridden per deployment with NEXT_PUBLIC_SITE_URL (no trailing
 * path needed) when a real domain is adopted.
 */
const FALLBACK_ORIGIN = "https://orbis-one-psi.vercel.app";

function siteOrigin(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (raw) {
    try {
      return new URL(raw).origin;
    } catch {
      /* fall through to the public demo origin */
    }
  }
  return FALLBACK_ORIGIN;
}

export const SITE_ORIGIN = siteOrigin();
export const IS_DEMO_MODE = !process.env.NEXT_PUBLIC_SUPABASE_URL;
export const IS_INDEXABLE =
  IS_DEMO_MODE &&
  process.env.NODE_ENV === "production" &&
  process.env.VERCEL_ENV !== "preview" &&
  process.env.NEXT_PUBLIC_ORBIS_ENVIRONMENT !== "test" &&
  process.env.NEXT_PUBLIC_ORBIS_ENVIRONMENT !== "preview";
