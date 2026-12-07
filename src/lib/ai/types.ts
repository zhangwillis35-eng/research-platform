export type AIProvider = "claude" | "gemini" | "gemini-pro" | "gemini-flash" | "deepseek" | "deepseek-fast" | "deepseek-pro" | "chatgpt" | "qwen" | "glm";

// Official DeepSeek API model ID serving DeepSeek-V4.1-Flash-1017
export const DEEPSEEK_MODEL = "deepseek-flash";
export const DEEPSEEK_MODEL_LABEL = "DeepSeek-V4.1-Flash-1017";

// Map provider IDs to actual model names
export const PROVIDER_MODELS: Record<AIProvider, string> = {
  "gemini": "gemini-3-flash-preview",
  "gemini-pro": "gemini-3.1-pro-preview",
  "gemini-flash": "gemini-3-flash-preview",
  claude: "claude-sonnet-4-20250514",
  chatgpt: "gpt-4o",
  // All DeepSeek aliases unified to DeepSeek-V4.1-Flash-1017 (API slug: deepseek-flash)
  deepseek: DEEPSEEK_MODEL,
  "deepseek-fast": DEEPSEEK_MODEL,
  "deepseek-pro": DEEPSEEK_MODEL,
  qwen: "qwen-plus",
  glm: "glm-4-plus",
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
