import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";

export const LOGTO_PROVIDER_ID = "logto";

export type LogtoConfig = {
  endpoint: string;
  appId: string;
  appSecret: string;
  issuer: string;
  discoveryUrl: string;
};

type LogtoEnv = Readonly<Record<string, string | undefined>>;

/**
 * Feature flag + config in one: Logto is on only when all three variables are
 * set and the endpoint is an http(s) URL. Anything less returns null so the
 * app keeps its pre-Logto behaviour instead of half-enabling a broken button.
 */
export function getLogtoConfig(env: LogtoEnv = process.env): LogtoConfig | null {
  const endpointRaw = env.LOGTO_ENDPOINT?.trim();
  const appId = env.LOGTO_APP_ID?.trim();
  const appSecret = env.LOGTO_APP_SECRET?.trim();
  if (!endpointRaw || !appId || !appSecret) return null;

  let parsed: URL;
  try {
    parsed = new URL(endpointRaw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;

  const endpoint = endpointRaw.replace(/\/+$/, "");
  const issuer = `${endpoint}/oidc`;
  return {
    endpoint,
    appId,
    appSecret,
    issuer,
    discoveryUrl: `${issuer}/.well-known/openid-configuration`,
  };
}

export const LOGTO_DIRECT_SIGN_IN = ["github", "google"] as const;
export type LogtoDirectSignIn = (typeof LOGTO_DIRECT_SIGN_IN)[number];

/** Client → server hints, carried in `signIn.oauth2({ additionalData })`. */
export type LogtoSignInHints = {
  directSignIn?: LogtoDirectSignIn;
  firstScreen?: "register";
};

/**
 * Translate the client's hints into Logto authorization params. `additionalData`
 * is client-controlled, so only allow-listed values pass through.
 */
export function logtoAuthorizationParams(data: unknown): Record<string, string> {
  if (!data || typeof data !== "object") return {};
  const { directSignIn, firstScreen } = data as Record<string, unknown>;
  const params: Record<string, string> = {};
  if (
    typeof directSignIn === "string" &&
    (LOGTO_DIRECT_SIGN_IN as readonly string[]).includes(directSignIn)
  ) {
    params.direct_sign_in = `social:${directSignIn}`;
  }
  if (firstScreen === "register") params.first_screen = "register";
  return params;
}

type LogtoProfile = {
  sub?: unknown;
  name?: unknown;
  username?: unknown;
  email?: unknown;
  picture?: unknown;
};

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

/**
 * Logto email sign-ups have no `name` claim, and Better Auth's generic OAuth
 * callback rejects a profile without one — fall back to username / email.
 */
export function mapLogtoProfile(profile: LogtoProfile): {
  id?: string;
  name?: string;
  image?: string;
} {
  const email = nonEmpty(profile.email);
  return {
    id: nonEmpty(profile.sub),
    name: nonEmpty(profile.name) ?? nonEmpty(profile.username) ?? email?.split("@")[0],
    image: nonEmpty(profile.picture),
  };
}

export function buildLogtoOAuthConfig(config: LogtoConfig): GenericOAuthConfig {
  return {
    providerId: LOGTO_PROVIDER_ID,
    clientId: config.appId,
    clientSecret: config.appSecret,
    discoveryUrl: config.discoveryUrl,
    issuer: config.issuer,
    requireIssuerValidation: true,
    pkce: true,
    scopes: ["openid", "profile", "email"],
    authorizationUrlParams: (ctx) =>
      logtoAuthorizationParams(
        (ctx.body as { additionalData?: unknown } | undefined)?.additionalData,
      ),
    mapProfileToUser: (profile) => mapLogtoProfile(profile),
  };
}
