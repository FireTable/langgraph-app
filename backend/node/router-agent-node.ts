import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableConfig } from "@langchain/core/runnables";
import { type Serialized } from "@langchain/core/load/serializable";
import { z } from "zod";

import { getChatModel } from "@/backend/model";
import { ROUTER_AGENT_PROMPT } from "@/backend/prompt/system";
import { hasUnprocessedFile, stripFileParts } from "@/lib/kb/extract";
import { prepareMessagesForInvoke, loadThreadSummariesForPrompt } from "@/backend/memory/template";
import { extractUserId } from "@/backend/memory/recall";
import { getAgentPrompt } from "@/backend/prompt/loader";
import { matchKeywordRoute, extractTextFromMessage } from "@/lib/router/keywords";
import { AGENT_CRITERIA, runDecisionModel } from "@/lib/provider/decision";
import { getDecisionModelConfig } from "@/lib/provider/model-registry";
import { capturingHandler } from "@/backend/callbacks";
import { recordLlmCall, computeCredits } from "@/lib/credit/charge";
import { getModelRate } from "@/lib/credit/build-model";

// ponytail: v5 tiered router cascade:
//   1. Rule Short-circuit: ANY HumanMessage has an unprocessed PDF/file → route to kbAgent (source: "rule").
//   2. Keyword Short-circuit: last HumanMessage matches priority keyword rules → route to target agent (source: "keyword").
//   3. System-One Decision Model:
//      - Route A: check DB provider for kind: ["decision"]
//      - Route B: check generic env (DECISION_MODEL_API_KEY)
//      - If either matches and confidence >= 0.70 → route to target agent (source: "decision").
//   4. Fallback to Chat Model (Route C: when neither A nor B exists, or on decision failure) → (source: "llm").

const RouteDecisionSchema = z.object({
  next: z.enum(["weatherAgent", "chatAgent", "cryptoAgent", "codeAgent", "kbAgent"]),
  source: z.enum(["rule", "keyword", "decision", "llm"]).optional(),
  matchedKey: z.string().optional(),
  confidence: z.number().optional(),
  probabilities: z.record(z.string(), z.number()).optional(),
});

const InvokeRouteDecisionSchema = z
  .object({
    next: z
      .enum(["weatherAgent", "chatAgent", "cryptoAgent", "codeAgent"])
      .describe(
        "The target specialized agent to dispatch execution to, determined by analyzing the user's message intent and requirements.",
      ),
  })
  .describe(
    "Routing decision indicating which downstream specialized agent should handle the user's input",
  );

export type RouterDecision = z.infer<typeof RouteDecisionSchema>;

const CLEF_CONFIDENCE_THRESHOLD = 0.7;

export async function routerAgentNode(
  state: { messages: BaseMessage[] },
  config?: RunnableConfig,
): Promise<{ routerDecision: RouterDecision }> {
  const userId = extractUserId(config);
  const lastUserMessage = state.messages.findLast((m) => m instanceof HumanMessage);

  // Tier 1 Short-circuit (Rule): any HumanMessage has an unprocessed file → kbAgent.
  if (hasUnprocessedFile(state.messages)) {
    return { routerDecision: { next: "kbAgent", source: "rule" } };
  }

  // Tier 2 Short-circuit (Keyword): last HumanMessage matches priority keyword rules.
  if (lastUserMessage) {
    const keywordResult = matchKeywordRoute(lastUserMessage);
    if (keywordResult) {
      return {
        routerDecision: {
          next: keywordResult.agent,
          source: "keyword",
          matchedKey: keywordResult.matchedKey,
        },
      };
    }
  }

  // Tier 3: Decision Model (Route A: DB provider with kind: "decision" | Route B: generic .env)
  if (lastUserMessage) {
    const userText = extractTextFromMessage(lastUserMessage);
    if (userText && userText.trim().length > 0) {
      const decisionConfig = await getDecisionModelConfig();

      if (decisionConfig) {
        const threadId =
          (config?.configurable?.thread_id as string | undefined) ??
          (config?.metadata?.thread_id as string | undefined) ??
          (config?.metadata?.langgraph_thread_id as string | undefined);

        const decisionRunId = crypto.randomUUID();
        const parentRunId = config?.runId;
        const shouldTrace = typeof threadId === "string" && threadId.length > 0;

        const promptText = [
          "system: You are a fast intent classification decision model. Route the user request to a specialized sub-agent if their domain criteria are clearly satisfied; otherwise choose chatAgent as the universal default.",
          "",
          "Candidate sub-agents and classification criteria:",
          ...Object.entries(AGENT_CRITERIA).map(([agent, desc]) => `• ${agent}: ${desc}`),
          "",
          `human: ${userText}`,
        ].join("\n");

        if (shouldTrace) {
          capturingHandler.handleLLMStart(
            {
              id: ["decision", decisionConfig.providerId ?? "generic", decisionConfig.modelName],
            } as unknown as Serialized,
            [promptText],
            decisionRunId,
            parentRunId,
            undefined,
            ["decision", decisionConfig.modelName],
            {
              ...config?.metadata,
              thread_id: threadId,
              userId: userId ?? undefined,
              ls_model_name: decisionConfig.modelName,
              ls_provider: decisionConfig.providerId ?? "decision",
              model_kind: "decision",
            },
            decisionConfig.modelName,
          );
        }

        try {
          const clefResult = await runDecisionModel(userText, {
            apiToken: decisionConfig.apiKey,
            baseUrl: decisionConfig.baseUrl,
            model: decisionConfig.modelName,
            accountId: decisionConfig.accountId,
          });

          if (clefResult && clefResult.confidence >= CLEF_CONFIDENCE_THRESHOLD) {
            if (userId && decisionConfig.providerId) {
              const usage = {
                input: clefResult.usage?.input_tokens ?? 0,
                output: clefResult.usage?.output_tokens ?? 0,
              };
              const rate = await getModelRate(
                decisionConfig.providerId,
                decisionConfig.modelName,
              ).catch(() => ({ inputPer1k: 0, outputPer1k: 0 }));
              const credits = computeCredits(usage, rate);

              await recordLlmCall({
                userId,
                providerId: decisionConfig.providerId,
                modelName: decisionConfig.modelName,
                agentName: "routerAgent",
                usage,
                status: "success",
                credits,
              }).catch((err) =>
                console.error("[Credit] Failed to record clef decision usage:", err),
              );
            }

            if (shouldTrace) {
              capturingHandler.handleLLMEnd(
                {
                  generations: [
                    [
                      {
                        text: JSON.stringify(clefResult),
                        message: {
                          role: "ai",
                          content: {
                            choice: clefResult.next,
                            confidence: clefResult.confidence,
                            probabilities: clefResult.probabilities,
                            source: "decision",
                          },
                          usage_metadata: {
                            input_tokens: clefResult.usage?.input_tokens ?? 0,
                            output_tokens: clefResult.usage?.output_tokens ?? 0,
                            total_tokens: clefResult.usage?.input_tokens ?? 0,
                          },
                        },
                      } as any,
                    ],
                  ],
                  llmOutput: {
                    tokenUsage: {
                      promptTokens: clefResult.usage?.input_tokens ?? 0,
                      completionTokens: clefResult.usage?.output_tokens ?? 0,
                      totalTokens: clefResult.usage?.input_tokens ?? 0,
                    },
                  },
                },
                decisionRunId,
              );
            }

            return {
              routerDecision: {
                next: clefResult.next,
                source: "decision",
                confidence: clefResult.confidence,
                probabilities: clefResult.probabilities,
              },
            };
          } else if (shouldTrace) {
            capturingHandler.handleLLMEnd(
              {
                generations: [
                  [
                    {
                      text: "fallback_to_chat",
                      message: {
                        role: "ai",
                        content: {
                          status: "fallback_to_chat",
                          reason: clefResult
                            ? `low_confidence (${clefResult.confidence.toFixed(2)} < ${CLEF_CONFIDENCE_THRESHOLD})`
                            : "clef_request_null_or_error",
                          clefResult: clefResult ?? null,
                        },
                      },
                    } as any,
                  ],
                ],
              },
              decisionRunId,
            );
          }
        } catch (err: unknown) {
          if (shouldTrace) {
            capturingHandler.handleChainError(
              err instanceof Error ? err : new Error(String(err)),
              decisionRunId,
            );
          }
        }
      }
    }
  }

  // Tier 4: Fallback to Chat Model (Route C: 当没有 .env 也没有 kind:decision，或者决策失败时走回 chat)
  const promptInfo = await getAgentPrompt("routerAgent", userId ?? undefined);
  const system = new SystemMessage(promptInfo.content);
  const threads = await loadThreadSummariesForPrompt(config);
  const trimmed = await prepareMessagesForInvoke(
    state.messages,
    threads?.summaries ?? [],
    userId ?? undefined,
    {
      includeToolMessages: false,
    },
  );

  const trimmedClean = trimmed.map(stripFileParts);
  const lastClean = lastUserMessage ? stripFileParts(lastUserMessage) : null;

  const invokeMessages = lastClean
    ? [system, ...trimmedClean.filter((m) => m.id !== lastClean.id), lastClean]
    : [system, ...trimmedClean];

  const chatModel = await getChatModel();
  const decision = (await chatModel
    .withStructuredOutput(InvokeRouteDecisionSchema, {
      name: "route_decision",
      method: "jsonSchema",
      strict: true,
    })
    .invoke(invokeMessages, {
      ...config,
      tags: [...(config?.tags ?? []), "nostream"],
    })) as RouterDecision;

  return {
    routerDecision: {
      ...decision,
      source: "llm",
    },
  };
}
