"use client";

import { createAuthClient } from "better-auth/react";
import { genericOAuthClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? undefined : window.location.origin,
  // Adds `signIn.oauth2` for the Logto provider; inert when the server has no
  // genericOAuth plugin registered (LOGTO_* unset) because nothing calls it.
  plugins: [genericOAuthClient()],
});

export const { signIn, signUp, signOut, useSession } = authClient;
