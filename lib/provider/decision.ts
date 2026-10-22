export type DecisionSubAgent = "weatherAgent" | "chatAgent" | "cryptoAgent" | "codeAgent";

export interface DecisionResult {
  next: DecisionSubAgent;
  confidence: number;
  probabilities?: Record<string, number>;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

// Backward-compatibility alias
export type ClefDecisionResult = DecisionResult;

export interface DecisionOptions {
  timeoutMs?: number;
  accountId?: string;
  apiToken?: string;
  baseUrl?: string;
  model?: string;
}

// Backward-compatibility alias
export type ClefDecisionOptions = DecisionOptions;

export const DEFAULT_DECISION_MODEL = "@cf/cloudflare/clef-flash";
const DEFAULT_TIMEOUT_MS = 1500;

/**
 * Standard classification criteria for System-One / Jev-style decision models.
 * Prioritizes explicit specialized domains; chatAgent acts as the universal default fallback.
 */
export const AGENT_CRITERIA: Record<DecisionSubAgent, string> = {
  cryptoAgent:
    "Explicit cryptocurrency or Web3 queries: coin prices, token tickers, crypto market trends/news, blockchain ecosystems (BTC, ETH, SOL, ArcBlock, etc.), DeFi, swaps, wallets",
  weatherAgent:
    "Explicit meteorological queries: weather forecasts, temperature, precipitation (rain, snow), air quality (AQI), typhoons, outdoor weather clothing advice",
  codeAgent:
    "Explicit programming queries: writing, refactoring, or debugging code/scripts, algorithms, data format transformations (JSON/CSV/Base64), regex, math computation",
  chatAgent:
    "Universal default fallback: any general conversation, open-domain Q&A, greeting, writing, translation, or query that does not clearly belong to the 3 specialized domains above",
};

export const DECISION_INSTRUCTIONS =
  "Route explicitly to weatherAgent, cryptoAgent, or codeAgent if the request clearly matches their domain. Otherwise, route to chatAgent as the universal default.";

/**
 * Call a System-One / Jev-style decision model (e.g. @cf/cloudflare/clef-flash, Typesafe Jev)
 * using a standard Bearer token and typed question schema.
 *
 * Returns the winning choice, calibrated confidence, and usage tokens.
 * Returns null if credentials are not configured or on network/API failure.
 */
export async function runDecisionModel(
  state: string,
  opts?: DecisionOptions,
): Promise<DecisionResult | null> {
  const model = opts?.model ?? process.env.DECISION_MODEL_NAME ?? DEFAULT_DECISION_MODEL;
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
    model: model.includes("clef-flash") ? "clef-flash" : model.includes("clef") ? "clef" : model,
    state,
    questions: {
      route: {
        type: "choice",
        instructions: DECISION_INSTRUCTIONS,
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
      console.warn(`Decision model request failed with status: ${res.status}`);
      return null;
    }

    const data = (await res.json()) as {
      success?: boolean;
      answers?: {
        route?: {
          type?: string;
          choice?: string;
          selected?: string;
          confidence?: number;
          probabilities?: Record<string, number>;
        };
      };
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
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
      };
    };

    // Support both Cloudflare Workers AI wrapper ({ result: { answers } }) and native System One / Jev format ({ answers })
    const answers = data.result?.answers ?? data.answers;
    if (!answers?.route) {
      return null;
    }

    const routeAns = answers.route;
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

    const usage = data.result?.usage ?? data.usage;

    return {
      next: choice,
      confidence,
      probabilities: routeAns.probabilities,
      usage: {
        input_tokens: usage?.input_tokens ?? 0,
        output_tokens: usage?.output_tokens ?? 0,
      },
    };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      console.warn(`Decision model request timed out after ${timeoutMs}ms`);
    } else {
      console.warn("Decision model request encountered error:", err);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Backward-compatibility export
export const runClefDecision = runDecisionModel;
