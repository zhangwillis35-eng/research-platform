/**
 * Empirically benchmarked concurrency limits for DeepSeek-V4.1-Flash-1017 (API model: deepseek-flash).
 *
 * Account limit: 2,500 concurrent connections on api.deepseek.com.
 * Benchmark summary (HTTP/1.1 pooled keep-alive, noThinking, real ScholarFlow prompts):
 *   - Relevance scoring (N=300): C=50 → 15.6s (19.2 req/s), C=100 → 9.2s (32.7 req/s),
 *     C=150 → 6.8s (44.2 req/s), C=200 → 5.4s (55.2 req/s, flat p50=2.30s, lowest p90=3.17s, 0% 429).
 *     Above C=200 (C=300/400), p50/p90 latency rises ~15-23% with diminishing wall-time gains.
 *   - Full-text analysis (N=80, ~6K chars input): C=20 → 11.2s, C=40 → 6.2s, C=60 → 5.7s,
 *     C=80 → 4.7s (16.9 req/s, 0% 429).
 *   - Transport: HTTP/1.1 pooled sockets beat HTTP/2 mux by 2.0-2.4x (CloudFront H2 stream cap).
 */
export const DEEPSEEK_CONCURRENCY = {
  /** Post-search relevance scoring (single paper/call, ~700 maxTokens, ~65% prefix cache hit) */
  SCORING: 200,
  /** Per-paper full-text deep analysis (~8K chars input, 1500 maxTokens + Prisma update) */
  FULLTEXT_ANALYSIS: 80,
  /** Upper ceiling when caller overrides concurrency in batch-analyze */
  FULLTEXT_ANALYSIS_MAX: 120,
  /** Multi-paper abstract batch analysis (10 papers/call, 4000-5000 maxTokens) */
  BATCH_ANALYSIS: 40,
  /** Weekly digest batch analysis (10 papers/call + DB updates) */
  WEEKLY_DIGEST: 30,
  /** Knowledge graph parallel sub-agents (8 papers/batch, 6000 maxTokens) */
  GRAPH_EXTRACT: 20,
  /** Batch variable extraction in /api/ai/analyze (10 papers/batch, 4096 maxTokens) */
  VARIABLES_BATCH: 30,
  /** Review-enhance gap search batch summaries (10 papers/batch) */
  REVIEW_ENHANCE_BATCH: 20,
  /** STORM review parallel section generation (long-form sections) */
  REVIEW_SECTIONS: 15,
  /** Background parallel paper section translation (8000 maxTokens/section) */
  TRANSLATE_SECTIONS: 15,
  /** GLiNER per-paper entity/relation extraction (~6K chars input) */
  GLINER_EXTRACT: 80,
} as const;
