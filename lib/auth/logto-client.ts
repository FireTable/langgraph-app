"use client";

import { authClient } from "@/lib/auth/client";
import { getLogtoConfig, LOGTO_PROVIDER_ID } from "@/lib/auth/logto";
import { hintsForEntry, type LogtoEntry } from "@/lib/auth/logto-popup";

/**
 * Client-side mirror of the server flag. The browser reads the boolean the
 * root layout injects into `window.__CONFIG__`; SSR of client components reads
 * the server env directly so both renders agree (CLAUDE.md rule 12).
 */
export function isLogtoEnabledClient(): boolean {
  if (typeof window !== "undefined") return window.__CONFIG__?.LOGTO_ENABLED === "true";
  return getLogtoConfig() !== null;
}

/** Starts the Logto authorization redirect in the current window. */
export function beginLogtoSignIn(opts: {
  entry: LogtoEntry;
  intent: "signIn" | "signUp";
  callbackURL: string;
  errorCallbackURL: string;
}) {
  return authClient.signIn.oauth2({
    providerId: LOGTO_PROVIDER_ID,
    callbackURL: opts.callbackURL,
    errorCallbackURL: opts.errorCallbackURL,
    additionalData: hintsForEntry(opts.entry, opts.intent),
  });
}
