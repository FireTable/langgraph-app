import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { AuthProvider } from "@/components/auth/auth-provider";
import { SignIn } from "@/components/auth/sign-in";
import { SignUp } from "@/components/auth/sign-up";
import { authClient } from "@/lib/auth/client";

function renderWithAuth(ui: ReactNode) {
  const client = new QueryClient();
  const Link = ({ children, href }: { children?: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  );
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider
        authClient={authClient}
        basePaths={{ auth: "/login", settings: "/settings" }}
        socialProviders={["github", "google"]}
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

describe("Plan B auth UI (Logto vs self-hosted fallback)", () => {
  beforeEach(() => {
    window.__CONFIG__ = {};
  });

  afterEach(() => {
    cleanup();
    delete window.__CONFIG__;
  });

  it("renders ONLY the unified FireTable button on SignIn when Logto is enabled", () => {
    window.__CONFIG__ = { LOGTO_ENABLED: "true" };
    const { container } = renderWithAuth(<SignIn />);

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Continue with FireTable");
    expect(screen.queryByRole("button", { name: /github/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /google/i })).not.toBeInTheDocument();
    expect(container.querySelector("form")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/email/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  });

  it("renders ONLY the unified FireTable button on SignUp when Logto is enabled", () => {
    window.__CONFIG__ = { LOGTO_ENABLED: "true" };
    const { container } = renderWithAuth(<SignUp />);

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Continue with FireTable");
    expect(screen.queryByRole("button", { name: /github/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /google/i })).not.toBeInTheDocument();
    expect(container.querySelector("form")).not.toBeInTheDocument();
  });

  it("keeps GitHub, Google, and the email/password form when Logto is off", () => {
    window.__CONFIG__ = {};
    const { container } = renderWithAuth(<SignIn />);

    expect(container.querySelector("form")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /github/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /google/i })).toBeInTheDocument();
    expect(screen.queryByText(/continue with firetable/i)).not.toBeInTheDocument();
  });
});
