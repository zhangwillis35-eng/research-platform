/**
 * Post-search LLM relevance re-ranking.
 *
 * Speed-optimized:
 * - NO full-text fetching (uses abstract only — full text is for batch-analyze)
 * - 200 concurrent AI calls (benchmarked optimal sweet spot on DeepSeek-V4.1-Flash-1017 / deepseek-flash)
 * - Batch mode disabled (single mode: 1 paper/call for best score differentiation)
 * - noThinking mode for fastest structured extraction
 */
import { callAI, DEEPSEEK_CONCURRENCY } from "@/lib/ai";
import type { AIProvider } from "@/lib/ai";
import type { UnifiedPaper } from "@/lib/sources/types";
import { concurrentPool } from "@/lib/concurrent-pool";
import { isNonResearchItem } from "./paper-ranking";

export interface RelevanceScore {
  paperId: string;
  score: number; // 0-10
  reason: string;
  keyMatch: string[];
  contribution: string;
  methodology: string;
  innovation: string;
  dataSource: string;
}

export interface ScoredPaper extends UnifiedPaper {
  relevanceScore?: number;
  relevanceReason?: string;
  relevanceKeyMatch?: string[];
  relevanceContribution?: string;
  relevanceMethodology?: string;
  relevanceInnovation?: string;
  relevanceDataSource?: string;
  hasFullText?: boolean;
}

// 200 concurrent — benchmarked optimal on DeepSeek-V4.1-Flash-1017 (deepseek-flash):
// flat p50=2.3s, lowest p90=3.17s, 55.2 req/s, 0% 429; 60-150 paper pools finish in 1 wave (~4.2s),
// 1000+ paper unlimited pools finish in ~20s with full per-paper differentiation.
const SCORING_CONCURRENCY = DEEPSEEK_CONCURRENCY.SCORING;
const SCORING_DEFAULT_PROVIDER: AIProvider = "deepseek-fast";

const SINGLE_SYSTEM = `You are a strict academic paper relevance scorer. Evaluate ONE paper against the user's query.

PROCEDURE (follow IN ORDER — your score must be the CONCLUSION of your analysis, not a first impression):
1. Identify the paper's PRIMARY research question from its title and abstract.
2. Compare it against the user's query: is the query topic the paper's main focus, a secondary aspect, or mere keyword overlap?
3. Write the "reason" field FIRST (2-3 sentences citing keywords from the title), THEN assign a score consistent with that reason.

SCORING RULES (follow EXACTLY):
- 10: Landmark breakthrough or canonical foundational/review study on the EXACT query topic — e.g., a flagship top-journal research article (Science, Nature, Cell, PNAS, UTD24, FT50, ABS 4*) directly studying the exact query topic, OR a seminal defining work / comprehensive peer-reviewed top-journal review of the exact topic
- 9: Major authoritative peer-reviewed study or comprehensive peer-reviewed review directly centered on the EXACT query topic
- 7-8: Paper directly studies the query topic as its PRIMARY focus (standard empirical studies, conference papers, and arXiv preprints/surveys directly on topic; an uncited or early preprint/survey should typically score 7-8 rather than 9-10 unless it is already a highly-cited defining paper)
- 5-6: Paper is related but the query topic is only a SECONDARY aspect — OR the item is a brief Letter, Comment, Response, Editorial, News article, podcast, or book review rather than a full original research paper or comprehensive review (MUST score at most 5-6 even if published in Science or Nature!)
- 3-4: Paper shares some keywords but studies a DIFFERENT topic
- 0-2: Paper is about a completely unrelated field

CRITICAL: Reserve 9-10 for genuinely authoritative landmark breakthroughs, foundational works, and comprehensive peer-reviewed reviews directly on the exact query topic — they should be RARE. Do NOT give 9-10 to brief news blurbs/commentaries or uncited early preprints over flagship peer-reviewed research articles directly studying the topic. You MUST differentiate: do not default to 8. Score 5-6 means the paper is NOT primarily an original research study on the query topic.

If "Key search dimensions" are listed, they show the BREADTH of the user's topic (synonyms; for relational queries, both causal directions):
- For a relational query (concept A x concept B), a paper primarily studying the A-B relationship in EITHER direction is on-topic (7-8).
- A paper about only ONE concept that never engages the other concept(s) is AT MOST 5-6, even if it matches a dimension keyword exactly.
- Never require a single paper to cover all dimensions.

Output JSON (Chinese text). "reason" MUST come before "score" and they must be consistent:
{"reason":"先分析：该论文的核心研究问题是什么，与查询主题的关系（2-3句话，引用论文标题中的关键词）","keyMatch":["匹配的概念"],"score":8,"contribution":"该论文的核心贡献（1-2句）","methodology":"研究方法（1句）","innovation":"创新点（1句）","dataSource":"摘要"}`;

function buildSinglePrompt(
  paper: UnifiedPaper,
  userQuery: string,
  translatedQuery: string | undefined,
  keyTerms?: string[]
): string {
  let queryDesc = translatedQuery
    ? `Query: "${userQuery}" (${translatedQuery})`
    : `Query: "${userQuery}"`;
  if (keyTerms && keyTerms.length > 0) {
    queryDesc += `\nKey search dimensions: ${keyTerms.join("; ")}`;
  }

  const ext = paper as any;
  const ctxs = ext._citationContexts as string[] | undefined;
  const tldr = ext._tldr as string | undefined;
  const badges = paper.journalRanking?.badges?.length ? ` [${paper.journalRanking.badges.join(", ")}]` : "";
  const yearStr = paper.year ? ` (${paper.year})` : "";
  const citeStr = paper.citationCount > 0 ? ` | Citations: ${paper.citationCount}` : "";
  const doiStr = paper.doi ? ` | DOI: ${paper.doi}` : "";
  const nonResearchNote = isNonResearchItem(paper)
    ? "\nPublication Type: Letter / Comment / Response / News / Editorial (NOT a full original research article)"
    : "";
  let paperText = `Title: ${paper.title}\nVenue: ${paper.venue ?? "Unknown"}${yearStr}${badges}${citeStr}${doiStr}${nonResearchNote}\nAbstract: ${paper.abstract ?? "N/A"}`;
  if (tldr) paperText += `\nTL;DR: ${tldr}`;
  if (ctxs && ctxs.length > 0) {
    paperText += `\nCitation Contexts (what other papers say about this paper):\n${ctxs.slice(0, 5).map(c => `- "${c}"`).join("\n")}`;
  }

  return `${queryDesc}\n\n${paperText}`;
}

/**
 * Extract a JSON object from LLM output, handling markdown fences, stray text,
 * single-element arrays, and nested wrapper objects (e.g. { result: { ... } }).
 */
function extractScoreObject(raw: string): Record<string, unknown> {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } else {
      throw new Error("No JSON object found in relevance scorer output");
    }
  }

  let obj: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!obj || typeof obj !== "object") {
    throw new Error("Parsed relevance score is not an object");
  }

  let rec = obj as Record<string, unknown>;
  // Unwrap wrapper objects like { result: { score, reason } } or { evaluation: { ... } }
  if (rec.score === undefined && rec.reason === undefined) {
    const values = Object.values(rec);
    for (const v of values) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const inner = v as Record<string, unknown>;
        if (inner.score !== undefined || inner.reason !== undefined) {
          rec = inner;
          break;
        }
      } else if (Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === "object") {
        const inner = v[0] as Record<string, unknown>;
        if (inner.score !== undefined || inner.reason !== undefined) {
          rec = inner;
          break;
        }
      }
    }
  }

  return rec;
}

function parseScoreStrict(s: Record<string, unknown>): RelevanceScore {
  const rawScore =
    typeof s.score === "number"
      ? s.score
      : typeof s.score === "string" && s.score.trim() !== ""
        ? Number(s.score)
        : NaN;

  const reason = typeof s.reason === "string" ? s.reason.trim() : "";

  // Reject malformed / empty outputs so the caller retries instead of saving fake 5 + ""
  if (!Number.isFinite(rawScore) || !reason) {
    throw new Error(
      `Invalid relevance score payload (score=${String(s.score)}, reasonLen=${reason.length})`
    );
  }

  const clampedScore = Math.min(10, Math.max(0, Math.round(rawScore * 10) / 10));
  const keyMatch = Array.isArray(s.keyMatch)
    ? s.keyMatch.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : [];

  return {
    paperId: String(s.index ?? ""),
    score: clampedScore,
    reason,
    keyMatch,
    contribution: typeof s.contribution === "string" ? s.contribution.trim() : "",
    methodology: typeof s.methodology === "string" ? s.methodology.trim() : "",
    innovation: typeof s.innovation === "string" ? s.innovation.trim() : "",
    dataSource: typeof s.dataSource === "string" && s.dataSource.trim() ? s.dataSource.trim() : "摘要",
  };
}

/**
 * Score relevance with citation context enrichment.
 * Always uses single-paper mode (1 paper / LLM call) at high concurrency so every paper
 * receives a differentiated score and full structured Chinese evaluation regardless of pool size.
 */
export async function scoreRelevance(
  papers: UnifiedPaper[],
  userQuery: string,
  translatedQuery: string | undefined,
  provider: AIProvider = SCORING_DEFAULT_PROVIDER,
  onProgress?: (scored: number, total: number) => void,
  onPaperScored?: (index: number, score: RelevanceScore) => void,
  signal?: AbortSignal,
  /** Key terms from the search plan — gives the scorer the topic's full facet breadth */
  keyTerms?: string[]
): Promise<ScoredPaper[]> {
  if (papers.length === 0) return [];

  // Always use deepseek-fast for scoring — fastest structured extraction model
  const scoringProvider: AIProvider = "deepseek-fast";

  // Enrich abstract-poor high-impact papers with targeted S2 citation contexts.
  // Note: full-batch abstracts + TL;DRs were ALREADY fetched in 1 request via batchLookupS2
  // during enrichment. Here we only supplement up to 4 high-citation papers that STILL lack
  // a complete abstract (<150 chars) and carry a valid DOI or 40-char S2 ID — strictly spaced
  // via acquireS2Slot with a 3.5s cap so we improve scoring quality on abstract-less landmark
  // papers WITHOUT triggering a 20-way S2 429 storm or freezing "0/N" for 10 seconds.
  try {
    const { getExtendedPaperInfo } = await import("@/lib/sources/semantic-scholar");
    const getValidS2Id = (p: UnifiedPaper): string | null => {
      if (p.source === "semantic_scholar" && p.externalId && /^[0-9a-f]{40}$/i.test(p.externalId)) {
        return p.externalId;
      }
      if (p.doi && p.doi.startsWith("10.")) return p.doi;
      return null;
    };

    const needContext = papers
      .filter((p) => {
        const hasShortAbstract = !p.abstract || p.abstract.length < 150;
        return hasShortAbstract && !(p as any).fullText && getValidS2Id(p) !== null;
      })
      .sort((a, b) => b.citationCount - a.citationCount)
      .slice(0, 4);

    if (needContext.length > 0 && !signal?.aborted) {
      console.log(`[relevance-scorer] Supplementing S2 citation contexts for ${needContext.length} abstract-poor papers...`);
      let ctxTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        (async () => {
          for (const paper of needContext) {
            if (signal?.aborted) break;
            const id = getValidS2Id(paper);
            if (!id) continue;
            const info = await getExtendedPaperInfo(id).catch(() => null);
            if (info) {
              const p = paper as any;
              if (info.contexts.length > 0) p._citationContexts = info.contexts;
              if (info.tldr && !p._tldr) p._tldr = info.tldr;
              if (info.abstract && info.abstract.length > (paper.abstract?.length ?? 0)) {
                paper.abstract = info.abstract;
              }
            }
          }
        })().finally(() => { if (ctxTimer) clearTimeout(ctxTimer); }),
        new Promise<void>((resolve) => { ctxTimer = setTimeout(resolve, 3500); }),
      ]);
    }
  } catch (err) {
    console.error("[relevance-scorer] Citation context fetch failed:", err);
  }

  // Emit 0/N right as DeepSeek scoring actually starts so the UI progresses within ~1-2s
  onProgress?.(0, papers.length);

  console.log(
    `[relevance-scorer] Scoring ${papers.length} papers (${scoringProvider}, single mode, ` +
    `${SCORING_CONCURRENCY} concurrent)`
  );

  const allScores = new Map<number, RelevanceScore>();
  let lastProgressEmit = 0;
  const progressStep = papers.length > 200 ? 10 : papers.length > 50 ? 5 : 1;

  // Always single mode: 1 paper per AI call — best score differentiation & full evaluation
  // Retries up to 4 times with exponential backoff on network/parse/validation errors
  await concurrentPool(
    papers,
    async (paper, idx) => {
      const MAX_ATTEMPTS = 4;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          const response = await callAI({
            provider: scoringProvider,
            system: SINGLE_SYSTEM,
            messages: [
              {
                role: "user",
                content: buildSinglePrompt(paper, userQuery, translatedQuery, keyTerms),
              },
            ],
            jsonMode: true,
            noThinking: true,
            temperature: 0,
            // 1024 — generous ceiling so verbose Chinese JSON (reason/contribution/methodology/innovation)
            // never truncates mid-object (model stops naturally at `}`)
            maxTokens: 1024,
            signal,
          });

          const rawObj = extractScoreObject(response.content);
          const score = parseScoreStrict(rawObj);
          allScores.set(idx, score);
          onPaperScored?.(idx, score);
          return; // success
        } catch (err) {
          // Caller aborted (client disconnect / stop button) — stop retrying immediately
          if (signal?.aborted) throw err;
          if (attempt < MAX_ATTEMPTS - 1) {
            // Exponential backoff: 1s, 2s, 4s
            const delay = 1000 * Math.pow(2, attempt);
            await new Promise(r => setTimeout(r, delay));
          } else {
            console.warn(`[relevance-scorer] Failed after ${MAX_ATTEMPTS} attempts for paper ${idx}: ${(err as Error).message?.slice(0, 100)}`);
          }
        }
      }
    },
    SCORING_CONCURRENCY,
    (completed, total) => {
      const now = Date.now();
      if (
        completed === 1 ||
        completed === total ||
        completed % progressStep === 0 ||
        now - lastProgressEmit >= 400
      ) {
        lastProgressEmit = now;
        onProgress?.(completed, total);
      }
      if (completed % 50 === 0 || completed === total) {
        console.log(`[relevance-scorer] Progress: ${completed}/${total} (scored=${allScores.size})`);
      }
    },
    signal
  );

  // Merge scores back into papers
  // Papers that failed scoring get undefined relevanceScore (not a fake default 5)
  return papers.map((paper, i) => {
    const score = allScores.get(i);
    return {
      ...paper,
      relevanceScore: score?.score,
      relevanceReason: score?.reason || "",
      relevanceContribution: score?.contribution || "",
      relevanceMethodology: score?.methodology || "",
      relevanceInnovation: score?.innovation || "",
      relevanceDataSource: score ? score.dataSource || "摘要" : "",
      relevanceKeyMatch: score?.keyMatch ?? [],
      hasFullText: false,
    } as ScoredPaper;
  });
}

/**
 * Filter and sort papers by relevance score.
 */
export function filterByRelevance(
  papers: ScoredPaper[],
  minScore: number = 4
): ScoredPaper[] {
  return papers
    .filter((p) => (p.relevanceScore ?? 0) >= minScore)
    .sort((a, b) => (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0));
}
