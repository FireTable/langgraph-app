"use client";

import { getTurnstileConfig } from "@/lib/auth/turnstile";

/**
 * Client-side mirror of the server Turnstile site key. Browser reads
 * `window.__CONFIG__` injected by RootLayout; SSR reads server env so both
 * renders agree (CLAUDE.md rule 12).
 */
export function getTurnstileSiteKeyClient(): string | undefined {
  if (typeof window !== "undefined") {
    const key = window.__CONFIG__?.TURNSTILE_SITE_KEY?.trim();
    return key || undefined;
  }
  return getTurnstileConfig()?.siteKey;
}

export function hasCaptchaToken(fetchOptions?: { headers?: HeadersInit }): boolean {
  const headers = fetchOptions?.headers;
  if (!headers) return false;
  if (headers instanceof Headers) {
    return Boolean(headers.get("x-captcha-response")?.trim());
  }
  if (Array.isArray(headers)) {
    return headers.some(([k, v]) => k.toLowerCase() === "x-captcha-response" && Boolean(v?.trim()));
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "x-captcha-response") {
      return typeof v === "string" && Boolean(v.trim());
    }
  }
  return false;
}
