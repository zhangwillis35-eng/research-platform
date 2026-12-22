import type { AIProvider, AIRequestOptions, AIResponse } from "./types";
import { callClaude, streamClaude } from "./claude-client";
import { callGemini, streamGemini } from "./gemini-client";
import { callDeepSeek, streamDeepSeek } from "./deepseek-client";
import { callOpenAI, streamOpenAI } from "./openai-client";
import { callQwen, streamQwen } from "./qwen-client";
import { callGLM, streamGLM } from "./glm-client";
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
    name: "DeepSeek-V4.1-Flash-1017（默认）",
    description: "最快的分析模型（deepseek-flash），高并发极速响应，免代理",
  },
  {
    id: "gemini-pro",
    name: "Gemini 3.1 Pro",
    description: "Google 最强模型，深度分析（大陆需代理）",
  },
  {
    id: "gemini",
    name: "Gemini 3.0 Flash",
    description: "Google Gemini，快速且能力强（大陆需代理）",
  },
  {
    id: "qwen",
    name: "通义千问 Qwen Plus",
    description: "阿里云大模型，国产免代理",
  },
  {
    id: "glm",
    name: "智谱 GLM-4 Plus",
    description: "智谱大模型，国产免代理",
  },
  {
    id: "chatgpt",
    name: "GPT-4o（暂停）",
    description: "OpenAI 旗舰模型（大陆需代理，暂未开放）",
  },
  {
    id: "claude",
    name: "Claude Sonnet 4（暂停）",
    description: "Anthropic Claude（大陆需代理，暂未开放）",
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
 * Normalize AIRequestOptions so any `{ role: "system" }` messages inside `messages`
 * are promoted into `options.system` instead of being silently dropped by providers.
 */
function normalizeOptions(options: AIRequestOptions): AIRequestOptions {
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

  if (!hadInlineSystem) return options;
  return {
    ...options,
    system: systemParts.join("\n\n"),
    messages: nonSystemMessages,
  };
}

export async function callAI(rawOptions: AIRequestOptions): Promise<AIResponse> {
  const options = normalizeOptions(rawOptions);
  let response: AIResponse;
  switch (options.provider) {
    case "claude":
      response = await callClaude(options);
      break;
    case "gemini":
    case "gemini-pro":
    case "gemini-flash":
      response = await callGemini(options);
      break;
    case "deepseek":
    case "deepseek-fast":
    case "deepseek-pro":
      response = await callDeepSeek(options);
      break;
    case "chatgpt":
      response = await callOpenAI(options);
      break;
    case "qwen":
      response = await callQwen(options);
      break;
    case "glm":
      response = await callGLM(options);
      break;
    default:
      throw new Error(`Unknown provider: ${options.provider}`);
  }
  trackUsage(response);
  return response;
}

export async function* streamAI(
  rawOptions: AIRequestOptions
): AsyncGenerator<string, AIResponse> {
  const options = normalizeOptions(rawOptions);
  let gen: AsyncGenerator<string, AIResponse>;
  switch (options.provider) {
    case "claude":
      gen = streamClaude(options);
      break;
    case "gemini":
    case "gemini-pro":
    case "gemini-flash":
      gen = streamGemini(options);
      break;
    case "deepseek":
    case "deepseek-fast":
    case "deepseek-pro":
      gen = streamDeepSeek(options);
      break;
    case "chatgpt":
      gen = streamOpenAI(options);
      break;
    case "qwen":
      gen = streamQwen(options);
      break;
    case "glm":
      gen = streamGLM(options);
      break;
    default:
      throw new Error(`Unknown provider: ${options.provider}`);
  }

  let result = await gen.next();
  while (!result.done) {
    yield result.value;
    result = await gen.next();
  }
  trackUsage(result.value);
  return result.value;
}
