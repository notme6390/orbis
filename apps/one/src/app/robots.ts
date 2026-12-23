import type { MetadataRoute } from "next";
import { IS_INDEXABLE, SITE_ORIGIN } from "@/lib/seo";

/**
 * Crawling is allowed in every deployment mode so crawlers can read the
 * meta robots directive (noindex on auth/workspace/preview deployments).
 * robots.txt is not an access control; authentication and RLS are.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/" }],
    ...(IS_INDEXABLE ? { sitemap: `${SITE_ORIGIN}/sitemap.xml` } : {}),
  };
}
