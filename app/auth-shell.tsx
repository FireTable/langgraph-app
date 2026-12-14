"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AuthProvider as BetterAuthUIProvider } from "@/components/auth/auth-provider";
import { authClient } from "@/lib/auth/client";
import { memorySettingsPlugin } from "@/components/auth/settings/memory-tab";
import { creditSettingsPlugin } from "@/components/auth/settings/credit-tab";
import { kbSettingsPlugin } from "@/components/auth/settings/kb-tab";
import { turnstileCaptchaPlugin } from "@/components/auth/turnstile-widget";
import { getTurnstileSiteKeyClient } from "@/lib/auth/turnstile-client";

export function AuthShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const plugins = [
    memorySettingsPlugin,
    creditSettingsPlugin,
    kbSettingsPlugin,
    ...(getTurnstileSiteKeyClient() ? [turnstileCaptchaPlugin] : []),
  ];
  return (
    <BetterAuthUIProvider
      authClient={authClient}
      basePaths={{ auth: "/login", settings: "/settings" }}
      socialProviders={["github", "google"]}
      multipleAccountsPerProvider={false}
      plugins={plugins}
      emailAndPassword={{
        minPasswordLength: 8,
        confirmPassword: true,
        requireEmailVerification: true,
      }}
      redirectTo="/chat"
      Link={Link}
      navigate={({ to, replace }) => (replace ? router.replace(to) : router.push(to))}
    >
      {children}
    </BetterAuthUIProvider>
  );
}
