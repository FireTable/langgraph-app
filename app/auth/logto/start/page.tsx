"use client";

import { useEffect, useRef, useState } from "react";

import { Spinner } from "@/components/ui/spinner";
import { beginLogtoSignIn } from "@/lib/auth/logto-client";
import { AUTH_POPUP_COMPLETE_PATH, parseEntry, popupCompleteUrl } from "@/lib/auth/logto-popup";
import { sanitizeReturnTo } from "@/lib/auth/return-to";

// Popup entry point: kicks off the Logto authorization redirect from inside the
// popup so the OAuth state cookie and the final session cookie are both set in
// this origin's first-party context.
export default function LogtoStartPage() {
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const params = new URLSearchParams(window.location.search);
    const entry = parseEntry(params.get("entry"));
    const intent = params.get("intent") === "signUp" ? "signUp" : "signIn";
    const returnTo = sanitizeReturnTo(params.get("returnTo"));
    const origin = window.location.origin;
    const completeURL = popupCompleteUrl(origin, returnTo);

    if (!entry) {
      window.location.replace(`${origin}${AUTH_POPUP_COMPLETE_PATH}?error=invalid_request`);
      return;
    }

    void beginLogtoSignIn({
      entry,
      intent,
      callbackURL: completeURL,
      errorCallbackURL: completeURL,
    }).then((res) => {
      if (res?.error) setError(res.error.message ?? "Could not start sign-in");
    });
  }, []);

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-sm">
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : (
        <>
          <Spinner />
          <p className="text-muted-foreground">Redirecting to FireTable ID…</p>
        </>
      )}
    </main>
  );
}
