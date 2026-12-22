export type AIProvider = "deepseek" | "deepseek-fast" | "deepseek-pro";

// Official DeepSeek API model ID serving DeepSeek-V4.1-Flash-1017
export const DEEPSEEK_MODEL = "deepseek-flash";
export const DEEPSEEK_MODEL_LABEL = "DeepSeek-V4.1-Flash-1017";

// All DeepSeek aliases unified to DeepSeek-V4.1-Flash-1017 (API slug: deepseek-flash)
export const PROVIDER_MODELS: Record<AIProvider, string> = {
  deepseek: DEEPSEEK_MODEL,
  "deepseek-fast": DEEPSEEK_MODEL,
  "deepseek-pro": DEEPSEEK_MODEL,
};

export interface AIMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AIRequestOptions {
  provider: AIProvider;
  messages: AIMessage[];
  system?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  /** Disable thinking/reasoning for faster structured extraction (DeepSeek only) */
  noThinking?: boolean;
  /** Per-request timeout in ms. Default: 60s. Use higher values for long-running operations (e.g., review generation with many papers). */
  timeoutMs?: number;
  /** Abort signal — propagates client disconnect / stop button down to the provider fetch. */
  signal?: AbortSignal;
}

export interface AIResponse {
  content: string;
  thinking?: string;
  provider: AIProvider;
  model: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}
