export type DecisionSubAgent = "weatherAgent" | "chatAgent" | "cryptoAgent" | "codeAgent";

export interface ClefDecisionResult {
  next: DecisionSubAgent;
  confidence: number;
  probabilities?: Record<string, number>;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

export interface ClefDecisionOptions {
  timeoutMs?: number;
  accountId?: string;
  apiToken?: string;
  baseUrl?: string;
  model?: string;
}

const DEFAULT_CLEF_MODEL = "@cf/cloudflare/clef-flash";
const DEFAULT_TIMEOUT_MS = 1500;

export const AGENT_CRITERIA: Record<DecisionSubAgent, string> = {
  weatherAgent:
    "Queries about weather, meteorological conditions, temperature, rain, forecast, air quality",
  cryptoAgent: "Queries about cryptocurrency, tokens, market prices, BTC, ETH, swap, wallet",
  codeAgent:
    "Programming code, writing or refactoring scripts, algorithms, data conversion, precise math formulas",
  chatAgent:
    "General conversation, translation, explanation, knowledge Q&A, writing, unstructured advice, fallback",
};

/**
 * Call Cloudflare Workers AI Clef-flash decision model using a standard Bearer token.
 * Returns the winning choice, calibrated confidence, and usage tokens.
 * Returns null if credentials are not configured or on network/API failure.
 */
export async function runClefDecision(
  state: string,
  opts?: ClefDecisionOptions,
): Promise<ClefDecisionResult | null> {
  const model = opts?.model ?? process.env.DECISION_MODEL_NAME ?? DEFAULT_CLEF_MODEL;
  const baseUrl = opts?.baseUrl ?? process.env.DECISION_MODEL_BASE_URL;

  let endpoint: string;
  if (baseUrl && baseUrl.trim().length > 0) {
    const cleanBase = baseUrl.trim().replace(/\/$/, "");
    // Cloudflare AI Gateway's /compat/v1 is OpenAI-only and returns HTTP 400 for Workers AI.
    // If the provider URL points to AI Gateway with /compat, transparently route to the Workers AI endpoint.
    if (cleanBase.includes("gateway.ai.cloudflare.com") && cleanBase.includes("/compat")) {
      const accountId =
        opts?.accountId ??
        cleanBase.match(/\/v1\/([a-f0-9]{32})\//)?.[1] ??
        cleanBase.match(/\/accounts\/([a-f0-9]{32})\//)?.[1] ??
        process.env.R2_ACCOUNT_ID;
      if (accountId) {
        endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
      } else {
        endpoint = cleanBase.endsWith(model) ? cleanBase : `${cleanBase}/${model}`;
      }
    } else {
      endpoint = cleanBase.endsWith(model) ? cleanBase : `${cleanBase}/${model}`;
    }
  } else {
    const accountId = opts?.accountId ?? process.env.R2_ACCOUNT_ID;
    if (accountId) {
      endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
    } else {
      return null;
    }
  }

  const apiToken = opts?.apiToken ?? process.env.DECISION_MODEL_API_KEY;

  if (!apiToken || apiToken.trim().length === 0) {
    return null;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiToken.trim()}`,
  };

  const payload = {
    model: model.includes("clef-flash") ? "clef-flash" : "clef",
    state,
    questions: {
      route: {
        type: "choice",
        instructions: "Which specialized sub-agent should handle this user request?",
        criteria: AGENT_CRITERIA,
      },
    },
  };

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      console.warn(`Clef-flash decision request failed with status: ${res.status}`);
      return null;
    }

    const data = (await res.json()) as {
      success?: boolean;
      result?: {
        answers?: {
          route?: {
            type?: string;
            choice?: string;
            selected?: string;
            confidence?: number;
            probabilities?: Record<string, number>;
          };
        };
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
        };
      };
    };

    if (!data.success || !data.result?.answers?.route) {
      return null;
    }

    const routeAns = data.result.answers.route;
    const choice = (routeAns.choice ?? routeAns.selected) as DecisionSubAgent;
    const confidence = typeof routeAns.confidence === "number" ? routeAns.confidence : 0;

    const validAgents: DecisionSubAgent[] = [
      "weatherAgent",
      "cryptoAgent",
      "codeAgent",
      "chatAgent",
    ];

    if (!validAgents.includes(choice)) {
      return null;
    }

    return {
      next: choice,
      confidence,
      probabilities: routeAns.probabilities,
      usage: {
        input_tokens: data.result.usage?.input_tokens ?? 0,
        output_tokens: data.result.usage?.output_tokens ?? 0,
      },
    };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      console.warn(`Clef-flash decision request timed out after ${timeoutMs}ms`);
    } else {
      console.warn("Clef-flash decision request encountered error:", err);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
