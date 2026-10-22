import type { MetadataRoute } from "next";

const SITE_URL = process.env.SITE_URL ?? "https://ai.firetable.tech";

// ponytail: marketing-only sitemap. /chat, /settings, and /login
// are auth-gated and don't belong in a public sitemap.
export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date();
  return [
    {
      url: `${SITE_URL}/`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: `${SITE_URL}/llms.txt`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.8,
    },
  ];
}
