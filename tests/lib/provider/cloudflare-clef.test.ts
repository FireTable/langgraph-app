import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runClefDecision } from "@/lib/provider/cloudflare-clef";

describe("runClefDecision", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns null if no credentials or account ID are present", async () => {
    const result = await runClefDecision("test query", {
      accountId: "",
      apiToken: "",
    });
    expect(result).toBeNull();
  });

  it("sends Bearer token Authorization header when apiToken is given", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        result: {
          answers: {
            route: {
              choice: "weatherAgent",
              confidence: 0.95,
              probabilities: { weatherAgent: 0.95, chatAgent: 0.05 },
            },
          },
          usage: { input_tokens: 50, output_tokens: 0 },
        },
      }),
    });
    globalThis.fetch = mockFetch;

    const result = await runClefDecision("tomorrow rain?", {
      accountId: "acc-123",
      apiToken: "cf-token-abc",
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toContain("acc-123/ai/run/@cf/cloudflare/clef-flash");
    expect(init.headers["Authorization"]).toBe("Bearer cf-token-abc");
    expect(result).toEqual({
      next: "weatherAgent",
      confidence: 0.95,
      probabilities: { weatherAgent: 0.95, chatAgent: 0.05 },
      usage: { input_tokens: 50, output_tokens: 0 },
    });
  });

  it("extracts accountId from baseUrl when baseUrl contains account hash", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        result: {
          answers: {
            route: {
              choice: "cryptoAgent",
              confidence: 0.98,
            },
          },
          usage: { input_tokens: 60, output_tokens: 0 },
        },
      }),
    });
    globalThis.fetch = mockFetch;

    const result = await runClefDecision("buy btc", {
      baseUrl:
        "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run",
      apiToken: "cf-token-xyz",
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/@cf/cloudflare/clef-flash",
    );
    expect(init.headers["Authorization"]).toBe("Bearer cf-token-xyz");
    expect(result?.next).toBe("cryptoAgent");
  });

  it("gracefully returns null when status is not ok", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
    });
    globalThis.fetch = mockFetch;

    const result = await runClefDecision("test", {
      accountId: "acc-123",
      apiToken: "valid-token",
    });

    expect(result).toBeNull();
  });

  it("gracefully returns null on abort / network timeout", async () => {
    const mockFetch = vi.fn().mockImplementation(() => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    globalThis.fetch = mockFetch;

    const result = await runClefDecision("test", {
      accountId: "acc-123",
      apiToken: "valid-token",
      timeoutMs: 10,
    });

    expect(result).toBeNull();
  });
});
