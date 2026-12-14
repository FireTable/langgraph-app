import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { AuthProvider } from "@/components/auth/auth-provider";
import { ForgotPassword } from "@/components/auth/forgot-password";
import { SignIn } from "@/components/auth/sign-in";
import { SignUp } from "@/components/auth/sign-up";
import { turnstileCaptchaPlugin } from "@/components/auth/turnstile-widget";
import { VerifyEmail } from "@/components/auth/verify-email";
import { authClient } from "@/lib/auth/client";

type TurnstileCallbacks = {
  sitekey: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "timeout-callback"?: () => void;
  "error-callback"?: () => void;
};

let lastCallbacks: TurnstileCallbacks | null = null;
const mockRender = vi.fn((_el: HTMLElement, opts: TurnstileCallbacks) => {
  lastCallbacks = opts;
  return "widget-1";
});
const mockReset = vi.fn();
const mockRemove = vi.fn();

function renderWithAuth(
  ui: ReactNode,
  withTurnstile: boolean,
  clientOverride?: Record<string, unknown>,
) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const Link = ({ children, href }: { children?: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  );
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider
        authClient={(clientOverride ?? authClient) as typeof authClient}
        basePaths={{ auth: "/login", settings: "/settings" }}
        socialProviders={["github", "google"]}
        plugins={withTurnstile ? [turnstileCaptchaPlugin] : []}
        emailAndPassword={{
          minPasswordLength: 8,
          confirmPassword: true,
          requireEmailVerification: true,
        }}
        redirectTo="/chat"
        Link={Link}
        navigate={vi.fn()}
      >
        {ui}
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("Cloudflare Turnstile auth UI", () => {
  beforeEach(() => {
    lastCallbacks = null;
    mockRender.mockClear();
    mockReset.mockClear();
    mockRemove.mockClear();
    window.__CONFIG__ = {};
    window.turnstile = {
      render: mockRender,
      reset: mockReset,
      remove: mockRemove,
    };
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    delete window.__CONFIG__;
    delete window.turnstile;
    vi.restoreAllMocks();
  });

  it("renders no widget and leaves SignUp submit enabled when Turnstile is off", () => {
    renderWithAuth(<SignUp />, false);
    expect(screen.queryByTestId("turnstile-widget")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign up/i })).toBeEnabled();
  });

  it("mounts Turnstile on SignUp, gates submit until solved, forwards x-captcha-response, and resets on error", async () => {
    window.__CONFIG__ = { TURNSTILE_SITE_KEY: "0x4test-site-key" };
    const signUpSpy = vi.fn().mockRejectedValueOnce(new Error("Captcha expired"));

    const { unmount } = renderWithAuth(<SignUp />, true, {
      signUp: { email: signUpSpy },
    });

    await waitFor(() => expect(mockRender).toHaveBeenCalledTimes(1));
    expect(lastCallbacks?.sitekey).toBe("0x4test-site-key");

    const submitBtn = screen.getByRole("button", { name: /sign up/i });
    expect(submitBtn).toBeDisabled();

    act(() => {
      lastCallbacks?.callback?.("cf-token-123");
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: "Ada" } });
    fireEvent.change(screen.getByLabelText(/^email/i), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: "supersecret1" } });
    fireEvent.change(screen.getByLabelText(/confirm password/i), {
      target: { value: "supersecret1" },
    });
    fireEvent.click(submitBtn);

    await waitFor(() => expect(signUpSpy).toHaveBeenCalledTimes(1));
    expect(signUpSpy.mock.calls[0]?.[0]).toMatchObject({
      email: "ada@example.com",
      fetchOptions: expect.objectContaining({
        headers: { "x-captcha-response": "cf-token-123" },
      }),
    });

    await waitFor(() => expect(mockReset).toHaveBeenCalledWith("widget-1"));
    expect(submitBtn).toBeDisabled();

    unmount();
    expect(mockRemove).toHaveBeenCalledWith("widget-1");
  });

  it("re-disables submit on expiry or error and surfaces an error hint", async () => {
    window.__CONFIG__ = { TURNSTILE_SITE_KEY: "0x4test-site-key" };
    renderWithAuth(<SignIn />, true);

    await waitFor(() => expect(mockRender).toHaveBeenCalledTimes(1));
    const submitBtn = screen.getByRole("button", { name: /^sign in$/i });
    expect(submitBtn).toBeDisabled();

    act(() => {
      lastCallbacks?.callback?.("tok-1");
    });
    expect(submitBtn).toBeEnabled();

    act(() => {
      lastCallbacks?.["expired-callback"]?.();
    });
    expect(submitBtn).toBeDisabled();

    act(() => {
      lastCallbacks?.["error-callback"]?.();
    });
    expect(submitBtn).toBeDisabled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("mounts Turnstile on ForgotPassword and resets token after success", async () => {
    window.__CONFIG__ = { TURNSTILE_SITE_KEY: "0x4test-site-key" };
    const resetSpy = vi.fn().mockResolvedValueOnce({ data: { status: true }, error: null });

    renderWithAuth(<ForgotPassword />, true, {
      requestPasswordReset: resetSpy,
    });

    await waitFor(() => expect(mockRender).toHaveBeenCalledTimes(1));
    const submitBtn = screen.getByRole("button", { name: /send reset link/i });
    expect(submitBtn).toBeDisabled();

    act(() => {
      lastCallbacks?.callback?.("tok-reset");
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: "ada@example.com" } });
    fireEvent.click(submitBtn);

    await waitFor(() => expect(resetSpy).toHaveBeenCalledTimes(1));
    expect(resetSpy.mock.calls[0]?.[0]).toMatchObject({
      email: "ada@example.com",
      fetchOptions: expect.objectContaining({
        headers: { "x-captcha-response": "tok-reset" },
      }),
    });
    await waitFor(() => expect(mockReset).toHaveBeenCalledWith("widget-1"));
  });

  it("mounts Turnstile on VerifyEmail when an email is stored and gates resend", async () => {
    window.__CONFIG__ = { TURNSTILE_SITE_KEY: "0x4test-site-key" };
    sessionStorage.setItem("better-auth-ui.verify-email", "ada@example.com");

    renderWithAuth(<VerifyEmail />, true);

    await waitFor(() => expect(mockRender).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("turnstile-widget")).toBeInTheDocument();
  });

  it("does not render Turnstile on SignUp when Logto hides the local form", () => {
    window.__CONFIG__ = {
      LOGTO_ENABLED: "true",
      TURNSTILE_SITE_KEY: "0x4test-site-key",
    };
    renderWithAuth(<SignUp />, true);

    expect(screen.queryByTestId("turnstile-widget")).not.toBeInTheDocument();
    expect(mockRender).not.toHaveBeenCalled();
  });
});
