import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  runDecisionModel,
  runClefDecision,
  AGENT_CRITERIA,
  DECISION_INSTRUCTIONS,
} from "@/lib/provider/decision";

describe("runDecisionModel", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("exports calibrated instructions prioritizing specialized domains over default chatAgent", () => {
    expect(DECISION_INSTRUCTIONS).toContain("chatAgent as the universal default");
    expect(AGENT_CRITERIA.chatAgent).toContain("Universal default fallback");
    expect(AGENT_CRITERIA.cryptoAgent).toContain("Explicit cryptocurrency or Web3");
    expect(AGENT_CRITERIA.weatherAgent).toContain("Explicit meteorological");
    expect(AGENT_CRITERIA.codeAgent).toContain("Explicit programming");
  });

  it("returns null if no credentials or account ID are present", async () => {
    const result = await runDecisionModel("test query", {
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

    const result = await runDecisionModel("tomorrow rain?", {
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

  it("supports native System-One / Jev response format without result wrapper", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: "jev-latest",
        answers: {
          route: {
            type: "choice",
            choice: "cryptoAgent",
            confidence: 0.92,
            probabilities: { cryptoAgent: 0.92, chatAgent: 0.08 },
          },
        },
        usage: { input_tokens: 45, output_tokens: 0 },
      }),
    });
    globalThis.fetch = mockFetch;

    const result = await runDecisionModel("btc price", {
      baseUrl: "https://api.typesafe.ai/v1/systemone",
      apiToken: "jev-key-123",
    });

    expect(result).toEqual({
      next: "cryptoAgent",
      confidence: 0.92,
      probabilities: { cryptoAgent: 0.92, chatAgent: 0.08 },
      usage: { input_tokens: 45, output_tokens: 0 },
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

    const result = await runDecisionModel("buy btc", {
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

  it("backward-compatible runClefDecision alias behaves identically", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        result: {
          answers: {
            route: {
              choice: "codeAgent",
              confidence: 0.88,
            },
          },
          usage: { input_tokens: 40, output_tokens: 0 },
        },
      }),
    });
    globalThis.fetch = mockFetch;

    const result = await runClefDecision("write python script", {
      baseUrl:
        "https://gateway.ai.cloudflare.com/v1/0123456789abcdef0123456789abcdef/default/compat/v1",
      apiToken: "cf-token-xyz",
    });

    expect(result?.next).toBe("codeAgent");
    expect(result?.confidence).toBe(0.88);
  });
});
