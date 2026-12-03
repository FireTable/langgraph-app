import { describe, expect, it } from "vitest";
import { sanitizeReturnTo } from "@/lib/auth/return-to";

describe("sanitizeReturnTo", () => {
  it("keeps same-origin relative paths with query and hash", () => {
    expect(sanitizeReturnTo("/chat")).toBe("/chat");
    expect(sanitizeReturnTo("/settings/account?tab=1#top")).toBe("/settings/account?tab=1#top");
  });

  it("falls back for missing or empty input", () => {
    expect(sanitizeReturnTo(undefined)).toBe("/chat");
    expect(sanitizeReturnTo(null)).toBe("/chat");
    expect(sanitizeReturnTo("")).toBe("/chat");
    expect(sanitizeReturnTo("", "/")).toBe("/");
  });

  it.each([
    "//evil.com",
    "//evil.com/chat",
    "/\\evil.com",
    "\\\\evil.com",
    "https://evil.com/chat",
    "http://localhost:3000/chat",
    "javascript:alert(1)",
    "chat",
    "/%2F%2Fevil.com",
    "/\t/evil.com",
    "/\n/evil.com",
    " /chat",
  ])("rejects %j", (value) => {
    expect(sanitizeReturnTo(value)).toBe("/chat");
  });

  it("never returns the auth popup pages themselves", () => {
    expect(sanitizeReturnTo("/auth/logto/complete")).toBe("/chat");
    expect(sanitizeReturnTo("/auth/logto/start?provider=github")).toBe("/chat");
  });

  it("rejects overly long values", () => {
    expect(sanitizeReturnTo(`/${"a".repeat(3000)}`)).toBe("/chat");
  });
});
