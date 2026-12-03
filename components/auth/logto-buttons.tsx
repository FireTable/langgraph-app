"use client";

import { getProviderName } from "@better-auth-ui/core";
import { providerIcons, useAuth } from "@better-auth-ui/react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { authClient } from "@/lib/auth/client";
import { beginLogtoSignIn } from "@/lib/auth/logto-client";
import {
  AUTH_CHANNEL,
  AUTH_POPUP_NAME,
  centeredPopupFeatures,
  parseAuthChannelMessage,
  popupStartUrl,
  prefersRedirect,
  type LogtoEntry,
} from "@/lib/auth/logto-popup";
import { sanitizeReturnTo } from "@/lib/auth/return-to";

type Intent = "signIn" | "signUp";

const SOCIAL_ENTRIES = ["github", "google"] as const;

function currentReturnTo(fallback: string): string {
  return sanitizeReturnTo(new URLSearchParams(window.location.search).get("returnTo"), fallback);
}

/**
 * Sign-in buttons when FireTable ID (Logto) is enabled. GitHub / Google go
 * through Logto with `direct_sign_in`, plus one entry for Logto's own email
 * flow. Runs in a centred popup; the completion page announces success on a
 * BroadcastChannel so this window refreshes its session without reloading.
 */
export function LogtoButtons({ intent = "signIn" }: { intent?: Intent }) {
  const { localization, redirectTo, navigate } = useAuth();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<LogtoEntry | null>(null);
  const popupWatch = useRef<number | null>(null);

  const stopWatching = useCallback(() => {
    if (popupWatch.current !== null) window.clearInterval(popupWatch.current);
    popupWatch.current = null;
  }, []);

  useEffect(() => {
    const error = new URLSearchParams(window.location.search).get("error");
    if (error) toast.error(`Sign-in failed: ${error.replaceAll("_", " ")}`);
  }, []);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(AUTH_CHANNEL);
    channel.onmessage = async (event) => {
      const msg = parseAuthChannelMessage(event.data);
      if (!msg) return;
      stopWatching();
      setPending(null);
      if (msg.type === "error") {
        toast.error(`Sign-in failed: ${msg.error.replaceAll("_", " ")}`);
        return;
      }
      authClient.$store.notify("$sessionSignal");
      await queryClient.invalidateQueries();
      navigate({ to: msg.returnTo, replace: true });
    };
    return () => {
      channel.close();
      stopWatching();
    };
  }, [navigate, queryClient, stopWatching]);

  const start = (entry: LogtoEntry) => {
    const returnTo = currentReturnTo(redirectTo);
    const redirect = () => {
      setPending(entry);
      const origin = window.location.origin;
      void beginLogtoSignIn({
        entry,
        intent,
        callbackURL: `${origin}${returnTo}`,
        errorCallbackURL: `${origin}/login`,
      }).then((res) => {
        if (res?.error) {
          setPending(null);
          toast.error(res.error.message ?? "Could not start sign-in");
        }
      });
    };

    if (prefersRedirect(window)) return redirect();

    // Opened synchronously inside the click handler so popup blockers allow it.
    const popup = window.open(
      popupStartUrl(entry, intent, returnTo),
      AUTH_POPUP_NAME,
      centeredPopupFeatures(window),
    );
    if (!popup) return redirect();

    popup.focus();
    setPending(entry);
    stopWatching();
    // Only resets the spinner; the BroadcastChannel listener stays live, so a
    // cross-origin opener-severing (COOP) false "closed" can't lose the result.
    popupWatch.current = window.setInterval(() => {
      if (popup.closed) {
        stopWatching();
        setPending(null);
      }
    }, 800);
  };

  const continueWith = (name: string) =>
    localization.auth.continueWith.replace("{{provider}}", name);

  return (
    <div className="flex flex-col gap-3">
      {SOCIAL_ENTRIES.map((provider) => {
        const Icon = providerIcons[provider];
        return (
          <Button
            key={provider}
            type="button"
            variant="outline"
            disabled={pending !== null}
            onClick={() => start(provider)}
            aria-label={getProviderName(provider)}
          >
            {pending === provider ? <Spinner /> : <Icon />}
            {continueWith(getProviderName(provider))}
          </Button>
        );
      })}
      <Button
        type="button"
        variant="outline"
        disabled={pending !== null}
        onClick={() => start("email")}
      >
        {pending === "email" ? <Spinner /> : null}
        {continueWith("FireTable ID")}
      </Button>
    </div>
  );
}
