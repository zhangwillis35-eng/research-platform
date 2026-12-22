import type { AIProvider, AIRequestOptions, AIResponse } from "./types";
import { callDeepSeek, streamDeepSeek } from "./deepseek-client";
import { logTokenUsage } from "../token-logger";

export type { AIProvider, AIRequestOptions, AIResponse } from "./types";
export { PROVIDER_MODELS, DEEPSEEK_MODEL, DEEPSEEK_MODEL_LABEL } from "./types";
export { DEEPSEEK_CONCURRENCY } from "./concurrency";

export const AI_PROVIDERS: {
  id: AIProvider;
  name: string;
  description: string;
}[] = [
  {
    id: "deepseek-fast",
    name: "DeepSeek-V4.1-Flash-1017",
    description: "DeepSeek 高并发极速分析模型（deepseek-flash），免代理直连",
  },
];

/** Context for token tracking — set per-request */
let _currentUserId: string | null = null;
let _currentEndpoint: string | null = null;

/** Set tracking context before AI calls in a request handler */
export function setAIContext(userId: string, endpoint?: string) {
  _currentUserId = userId;
  _currentEndpoint = endpoint ?? null;
}

function trackUsage(response: AIResponse) {
  if (_currentUserId && response.usage) {
    logTokenUsage({
      userId: _currentUserId,
      provider: response.provider,
      model: response.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      endpoint: _currentEndpoint ?? undefined,
    });
  }
}

/**
 * Normalize AIRequestOptions:
 * 1. Promote any `{ role: "system" }` messages inside `messages` into `options.system`.
 * 2. Coerce any legacy provider slug (e.g. from stale client cache) to `"deepseek-fast"`.
 */
function normalizeOptions(options: AIRequestOptions): AIRequestOptions {
  const safeProvider: AIProvider =
    options.provider === "deepseek" ||
    options.provider === "deepseek-fast" ||
    options.provider === "deepseek-pro"
      ? options.provider
      : "deepseek-fast";

  const systemParts: string[] = [];
  if (options.system) systemParts.push(options.system);
  const nonSystemMessages: AIRequestOptions["messages"] = [];
  let hadInlineSystem = false;

  for (const m of options.messages) {
    if (m.role === "system") {
      hadInlineSystem = true;
      if (m.content) systemParts.push(m.content);
    } else {
      nonSystemMessages.push(m);
    }
  }

  return {
    ...options,
    provider: safeProvider,
    ...(hadInlineSystem
      ? { system: systemParts.join("\n\n"), messages: nonSystemMessages }
      : {}),
  };
}

export async function callAI(rawOptions: AIRequestOptions): Promise<AIResponse> {
  const options = normalizeOptions(rawOptions);
  const response = await callDeepSeek(options);
  trackUsage(response);
  return response;
}

export async function* streamAI(
  rawOptions: AIRequestOptions
): AsyncGenerator<string, AIResponse> {
  const options = normalizeOptions(rawOptions);
  const gen = streamDeepSeek(options);

  let result = await gen.next();
  while (!result.done) {
    yield result.value;
    result = await gen.next();
  }
  trackUsage(result.value);
  return result.value;
}
