import type { CloudflareTurnstileOptions } from "better-auth/plugins";

export const TURNSTILE_PROTECTED_ENDPOINTS = [
  "/sign-up/email",
  "/sign-in/email",
  "/request-password-reset",
  "/send-verification-email",
] as const;

export const TURNSTILE_IP_HEADERS = ["cf-connecting-ip", "x-forwarded-for"] as const;

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type TurnstileConfig = {
  siteKey: string;
  secretKey: string;
};

type TurnstileEnv = Readonly<Record<string, string | undefined>>;

/**
 * Feature flag + config in one: Turnstile is active only when both site and
 * secret keys are set, preventing a half-configured deploy from locking users out.
 */
export function getTurnstileConfig(env: TurnstileEnv = process.env): TurnstileConfig | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secretKey) return null;
  return { siteKey, secretKey };
}

function nonLocalHostname(baseURL: string): string | null {
  try {
    const { hostname } = new URL(baseURL);
    if (!hostname || LOCAL_HOSTNAMES.has(hostname.toLowerCase())) return null;
    return hostname;
  } catch {
    return null;
  }
}

export function buildTurnstileCaptchaOptions(
  config: TurnstileConfig,
  baseURL: string,
): CloudflareTurnstileOptions {
  const hostname = nonLocalHostname(baseURL);
  return {
    provider: "cloudflare-turnstile",
    secretKey: config.secretKey,
    endpoints: [...TURNSTILE_PROTECTED_ENDPOINTS],
    ...(hostname ? { allowedHostnames: [hostname] } : {}),
  };
}
