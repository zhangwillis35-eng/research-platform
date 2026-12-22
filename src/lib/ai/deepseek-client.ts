/**
 * DeepSeek client — unified on DeepSeek-V4.1-Flash-1017 (official API slug: `deepseek-flash`).
 *
 * Optimizations:
 * - Persistent direct HTTP/1.1 pooled keep-alive sockets (300 connections, 60s keepAlive)
 *   — avoids local proxy bottlenecks and CloudFront HTTP/2 stream cap (2.0-2.4x faster)
 * - stream_options.include_usage for streaming token tracking
 * - noThinking disables reasoning tokens (~2x faster for structured extraction)
 * - Prefix caching: system prompt placed first for automatic DeepSeek cache hits (~65%)
 */
import type { AIRequestOptions, AIResponse } from "./types";
import { DEEPSEEK_MODEL, PROVIDER_MODELS } from "./types";
import { fetchWithRetry } from "@/lib/retry-fetch";
import { getEnv } from "@/lib/env";

const DEEPSEEK_BASE = "https://api.deepseek.com";

function getApiKey(): string {
  const key = getEnv("DEEPSEEK_API_KEY");
  if (!key) throw new Error("DEEPSEEK_API_KEY not set");
  return key;
}

function getModel(provider: string): string {
  return PROVIDER_MODELS[provider as keyof typeof PROVIDER_MODELS] ?? DEEPSEEK_MODEL;
}

/** Shared headers — keep-alive for connection reuse across concurrent calls */
function baseHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    Connection: "keep-alive",
  };
}

/** Build common request body for both streaming and non-streaming calls */
function buildBody(options: AIRequestOptions, model: string, stream: boolean) {
  const messages: Array<{ role: string; content: string }> = [];
  if (options.system) messages.push({ role: "system", content: options.system });
  for (const m of options.messages) {
    if (m.role === "system") continue;
    messages.push({ role: m.role, content: m.content });
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    max_tokens: options.maxTokens ?? 4096,
    temperature: options.temperature ?? 0.3,
  };

  if (stream) {
    body.stream = true;
    // Request usage stats in the final streaming chunk
    body.stream_options = { include_usage: true };
  }

  // DeepSeek-V4.1-Flash-1017 (`deepseek-flash`) enables thinking by default;
  // disable reasoning tokens when noThinking is requested for fastest throughput.
  if (options.noThinking) {
    body.thinking = { type: "disabled" };
  }

  if (options.jsonMode) {
    body.response_format = { type: "json_object" };
  }

  return body;
}

export async function callDeepSeek(options: AIRequestOptions): Promise<AIResponse> {
  const apiKey = getApiKey();
  const model = getModel(options.provider);

  const body = buildBody(options, model, false);

  const res = await fetchWithRetry(
    `${DEEPSEEK_BASE}/chat/completions`,
    {
      method: "POST",
      headers: baseHeaders(apiKey),
      body: JSON.stringify(body),
    },
    {
      maxRetries: 3,
      baseDelayMs: 1000,
      maxDelayMs: 10000,
      retryOn: [429, 500, 502, 503],
      timeoutMs: options.timeoutMs ?? 60000,
      signal: options.signal,
      direct: true,
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`DeepSeek API error ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    choices: Array<{ message: { content: string; reasoning_content?: string } }>;
    model: string;
    usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number };
  };

  // Log prefix cache hit rate (DeepSeek auto-caches common prefixes)
  if (data.usage?.prompt_cache_hit_tokens) {
    const hit = data.usage.prompt_cache_hit_tokens;
    const miss = data.usage.prompt_cache_miss_tokens ?? 0;
    const rate = Math.round((hit / (hit + miss)) * 100);
    console.log(`[deepseek] Cache: ${hit} hit / ${miss} miss (${rate}%)`);
  }

  return {
    content: data.choices[0]?.message?.content ?? "",
    thinking: data.choices[0]?.message?.reasoning_content || undefined,
    provider: options.provider,
    model: data.model,
    usage: data.usage
      ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens ?? 0 }
      : undefined,
  };
}

export async function* streamDeepSeek(
  options: AIRequestOptions
): AsyncGenerator<string, AIResponse> {
  const apiKey = getApiKey();
  const model = getModel(options.provider);

  const body = buildBody(options, model, true);

  // Streaming: direct pooled HTTP/1.1 + initial 429/503 retry + 300s cap
  const res = await fetchWithRetry(
    `${DEEPSEEK_BASE}/chat/completions`,
    {
      method: "POST",
      headers: baseHeaders(apiKey),
      body: JSON.stringify(body),
    },
    {
      maxRetries: 2,
      baseDelayMs: 1000,
      maxDelayMs: 8000,
      retryOn: [429, 500, 502, 503],
      timeoutMs: options.timeoutMs ?? 300_000,
      signal: options.signal,
      direct: true,
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`DeepSeek stream error ${res.status}: ${errText.slice(0, 300)}`);
  }

  let fullText = "";
  let usage: { inputTokens: number; outputTokens: number } | undefined;
  const reader = res.body as unknown as AsyncIterable<Buffer | Uint8Array>;
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  for await (const chunk of reader) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const jsonStr = line.slice(6).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(jsonStr) as {
          choices: Array<{ delta: { content?: string } }>;
          usage?: { prompt_tokens: number; completion_tokens: number };
        };

        // Content delta
        const text = parsed.choices[0]?.delta?.content ?? "";
        if (text) {
          fullText += text;
          yield text;
        }

        // Usage stats appear in the final chunk when stream_options.include_usage is set
        if (parsed.usage) {
          usage = {
            inputTokens: parsed.usage.prompt_tokens,
            outputTokens: parsed.usage.completion_tokens ?? 0,
          };
        }
      } catch { /* skip malformed chunks */ }
    }
  }

  return { content: fullText, provider: options.provider, model, usage };
}
