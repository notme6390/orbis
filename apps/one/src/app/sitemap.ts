import type { MetadataRoute } from "next";
import { IS_INDEXABLE, SITE_ORIGIN } from "@/lib/seo";

/**
 * Only the public demo entrance is listed, and only when this deployment
 * is indexable (see src/lib/seo.ts). Auth/workspace/preview deployments
 * serve an empty sitemap rather than advertising a noindex URL.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  if (!IS_INDEXABLE) return [];
  return [
    {
      url: `${SITE_ORIGIN}/`,
      changeFrequency: "weekly",
      priority: 1,
    },
  ];
}
