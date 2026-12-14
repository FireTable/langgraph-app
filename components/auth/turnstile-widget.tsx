"use client";

import { useFetchOptions } from "@better-auth-ui/react";
import { useEffect, useRef, useState } from "react";
import { getTurnstileSiteKeyClient } from "@/lib/auth/turnstile-client";

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileRenderOptions = {
  sitekey: string;
  theme?: "light" | "dark" | "auto";
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "timeout-callback"?: () => void;
  "error-callback"?: () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptLoadPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile is browser-only"));
  }
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptLoadPromise) return scriptLoadPromise;

  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    );
    const script = existing ?? document.createElement("script");

    const onLoad = () => {
      if (window.turnstile) {
        resolve(window.turnstile);
      } else {
        scriptLoadPromise = null;
        reject(new Error("Turnstile script loaded without exposing window.turnstile"));
      }
    };
    const onError = () => {
      scriptLoadPromise = null;
      reject(new Error("Failed to load Cloudflare Turnstile"));
    };

    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });

    if (!existing) {
      script.src = TURNSTILE_SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });

  return scriptLoadPromise;
}

export function TurnstileCaptcha() {
  const siteKey = getTurnstileSiteKeyClient();
  const { setFetchOptions, registerReset } = useFetchOptions();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    if (!siteKey) return;
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;

    const mount = (api: TurnstileApi) => {
      if (cancelled || !containerRef.current) return;
      widgetIdRef.current = api.render(containerRef.current, {
        sitekey: siteKey,
        theme: "auto",
        callback: (token) => {
          setHasError(false);
          setFetchOptions({ headers: { "x-captcha-response": token } });
        },
        "expired-callback": () => {
          setFetchOptions(undefined);
        },
        "timeout-callback": () => {
          setFetchOptions(undefined);
        },
        "error-callback": () => {
          setFetchOptions(undefined);
          setHasError(true);
        },
      });
      registerReset(() => {
        if (widgetIdRef.current && window.turnstile) {
          window.turnstile.reset(widgetIdRef.current);
        }
      });
    };

    loadTurnstileScript()
      .then(mount)
      .catch(() => {
        if (!cancelled) {
          setFetchOptions(undefined);
          setHasError(true);
        }
      });

    return () => {
      cancelled = true;
      setFetchOptions(undefined);
      registerReset(null);
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, setFetchOptions, registerReset]);

  if (!siteKey) return null;

  return (
    <div className="flex flex-col items-center gap-1.5" data-testid="turnstile-widget">
      <div ref={containerRef} />
      {hasError && (
        <p role="alert" className="text-destructive text-xs">
          Security check failed to load. Please refresh and try again.
        </p>
      )}
    </div>
  );
}

export const turnstileCaptchaPlugin = {
  id: "turnstile-captcha",
  captchaComponent: TurnstileCaptcha,
};
