export const DEFAULT_RETURN_TO = "/chat";

const MAX_LENGTH = 2048;
const SENTINEL_ORIGIN = "http://return-to.invalid";
// Whitespace, control chars and backslashes are what browsers "repair" into
// protocol-relative URLs (`/\evil.com`, `/\t/evil.com`), so refuse them outright.
const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f\\]/;

/**
 * Accept only same-origin relative paths for post-sign-in navigation; anything
 * else (absolute URLs, `//host`, encoded variants, the popup pages themselves)
 * collapses to `fallback` so an attacker-controlled `returnTo` can't become an
 * open redirect.
 */
export function sanitizeReturnTo(
  value: string | null | undefined,
  fallback: string = DEFAULT_RETURN_TO,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || UNSAFE_CHARS.test(value)) return fallback;

  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return fallback;
  }
  if (decoded.startsWith("//") || UNSAFE_CHARS.test(decoded)) return fallback;

  let url: URL;
  try {
    url = new URL(value, SENTINEL_ORIGIN);
  } catch {
    return fallback;
  }
  if (url.origin !== SENTINEL_ORIGIN) return fallback;
  if (url.pathname.startsWith("/auth/logto/")) return fallback;

  return `${url.pathname}${url.search}${url.hash}`;
}
