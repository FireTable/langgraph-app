import { sanitizeReturnTo } from "@/lib/auth/return-to";
import type { LogtoSignInHints } from "@/lib/auth/logto";

export const AUTH_CHANNEL = "firetable-auth";
export const AUTH_POPUP_NAME = "firetable-auth";
export const AUTH_POPUP_START_PATH = "/auth/logto/start";
export const AUTH_POPUP_COMPLETE_PATH = "/auth/logto/complete";
export const POPUP_WIDTH = 460;
export const POPUP_HEIGHT = 640;

export type LogtoEntry = "github" | "google" | "email";

export type AuthChannelMessage =
  | { type: "signed-in"; returnTo: string }
  | { type: "error"; error: string };

export function parseAuthChannelMessage(data: unknown): AuthChannelMessage | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.type === "signed-in" && typeof msg.returnTo === "string") {
    return { type: "signed-in", returnTo: sanitizeReturnTo(msg.returnTo) };
  }
  if (msg.type === "error" && typeof msg.error === "string") {
    return { type: "error", error: msg.error.slice(0, 200) };
  }
  return null;
}

export function hintsForEntry(entry: LogtoEntry, intent: "signIn" | "signUp"): LogtoSignInHints {
  if (entry === "github" || entry === "google") return { directSignIn: entry };
  return intent === "signUp" ? { firstScreen: "register" } : {};
}

export function parseEntry(value: string | null): LogtoEntry | null {
  return value === "github" || value === "google" || value === "email" ? value : null;
}

type ScreenBox = {
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
};

export function centeredPopupFeatures(
  box: ScreenBox,
  width = POPUP_WIDTH,
  height = POPUP_HEIGHT,
): string {
  const left = Math.max(0, Math.round(box.screenX + (box.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(box.screenY + (box.outerHeight - height) / 2));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top}`;
}

export function popupStartUrl(entry: LogtoEntry, intent: "signIn" | "signUp", returnTo: string) {
  const qs = new URLSearchParams({ entry, intent, returnTo: sanitizeReturnTo(returnTo) });
  return `${AUTH_POPUP_START_PATH}?${qs.toString()}`;
}

export function popupCompleteUrl(origin: string, returnTo: string) {
  const qs = new URLSearchParams({ returnTo: sanitizeReturnTo(returnTo) });
  return `${origin}${AUTH_POPUP_COMPLETE_PATH}?${qs.toString()}`;
}

/** Small screens and touch-first devices get a full-page redirect instead of a popup. */
export function prefersRedirect(win: Pick<Window, "matchMedia">): boolean {
  return win.matchMedia("(max-width: 640px), (pointer: coarse)").matches;
}
