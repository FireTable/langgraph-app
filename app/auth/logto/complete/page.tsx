"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { AUTH_CHANNEL, type AuthChannelMessage } from "@/lib/auth/logto-popup";
import { sanitizeReturnTo } from "@/lib/auth/return-to";

// Same-origin landing page for the popup. Better Auth has already set the
// session cookie by the time it redirects here; this page only tells the
// opener (via BroadcastChannel, which survives COOP severing `window.opener`)
// and closes itself.
export default function LogtoCompletePage() {
  const [state, setState] = useState<{ error: string | null; returnTo: string } | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const error = params.get("error");
    const returnTo = sanitizeReturnTo(params.get("returnTo"));
    setState({ error, returnTo });

    const message: AuthChannelMessage = error
      ? { type: "error", error }
      : { type: "signed-in", returnTo };
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(AUTH_CHANNEL);
      channel.postMessage(message);
      channel.close();
    }
    window.close();
  }, []);

  if (!state) return null;

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      {state.error ? (
        <p role="alert" className="text-destructive">
          Sign-in failed: {state.error.replaceAll("_", " ")}
        </p>
      ) : (
        <p>You are signed in. You can close this window.</p>
      )}
      <Link className="underline underline-offset-4" href={state.error ? "/login" : state.returnTo}>
        {state.error ? "Back to sign in" : "Continue"}
      </Link>
    </main>
  );
}
