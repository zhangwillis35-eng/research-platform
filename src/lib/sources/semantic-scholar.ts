import type { UnifiedPaper, SearchOptions, SearchResult } from "./types";
import { fetchWithRetry } from "@/lib/retry-fetch";
import { getEnv } from "@/lib/env";

const BASE_URL = "https://api.semanticscholar.org/graph/v1";
const REC_URL = "https://api.semanticscholar.org/recommendations/v1";
const FIELDS =
  "title,abstract,year,citationCount,referenceCount,authors,venue,externalIds,openAccessPdf,s2FieldsOfStudy,tldr";

// Extended fields including full-text availability indicators
const EXTENDED_FIELDS =
  "title,abstract,year,citationCount,referenceCount,authors,venue,externalIds,openAccessPdf,s2FieldsOfStudy,tldr,isOpenAccess,publicationTypes";

function getHeaders(): HeadersInit {
  const headers: HeadersInit = { "Content-Type": "application/json" };
  const apiKey = getEnv("SEMANTIC_SCHOLAR_API_KEY");
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

function mapPaper(p: Record<string, unknown>): UnifiedPaper {
  const tldr = p.tldr as { text?: string } | undefined;
  const abstract = (p.abstract as string) ?? tldr?.text;
  return {
    title: p.title as string,
    abstract,
    authors: ((p.authors as Array<{ name: string; authorId?: string }>) ?? []).map(
      (a) => ({ name: a.name, authorId: a.authorId })
    ),
    year: p.year as number | undefined,
    venue: p.venue as string | undefined,
    citationCount: (p.citationCount as number) ?? 0,
    referenceCount: (p.referenceCount as number) ?? 0,
    doi: (p.externalIds as Record<string, string>)?.DOI,
    externalId: p.paperId as string,
    source: "semantic_scholar" as const,
    pdfUrl: (p.openAccessPdf as { url?: string })?.url,
    openAccessPdf: (p.openAccessPdf as { url?: string })?.url,
    fieldsOfStudy: (
      (p.s2FieldsOfStudy as Array<{ category: string }>) ?? []
    ).map((f) => f.category),
    rawMetadata: p,
  };
}

// ─── Basic search ──────────────────────────────

// Semantic Scholar enforces ~1 req/sec rate limit on standard keys / unauthenticated calls.
// Space concurrent search calls so parallel smart-search queries don't burst into HTTP 429.
let s2QueueTail: Promise<void> = Promise.resolve();
let s2LastCallAt = 0;

async function acquireS2Slot(): Promise<void> {
  const minIntervalMs = getEnv("SEMANTIC_SCHOLAR_API_KEY") ? 1050 : 1200;
  const prev = s2QueueTail;
  let release!: () => void;
  s2QueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  const wait = Math.max(0, s2LastCallAt + minIntervalMs - Date.now());
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, wait));
  }
  s2LastCallAt = Date.now();
  release();
}

/**
 * Semantic Scholar `/paper/search` uses plain keyword relevance search and
 * degrades or fails on nested boolean `(A OR B) AND (C OR D)` strings.
 */
function sanitizeS2Query(query: string): string {
  const cleaned = query
    .replace(/[()"]/g, " ")
    .replace(/\b(AND|OR|NOT)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Deduplicate repeated words while keeping order, cap at ~12 words / 160 chars
  const seen = new Set<string>();
  const words: string[] = [];
  for (const w of cleaned.split(" ")) {
    const low = w.toLowerCase();
    if (!low || seen.has(low)) continue;
    seen.add(low);
    words.push(w);
    if (words.length >= 12) break;
  }
  return words.join(" ").slice(0, 160);
}

export async function searchSemanticScholar(
  options: SearchOptions
): Promise<SearchResult> {
  const { query, limit = 20, yearFrom, yearTo } = options;
  const cleanQuery = sanitizeS2Query(query);
  if (!cleanQuery) {
    return { papers: [], total: 0, source: "semantic_scholar" };
  }

  const params = new URLSearchParams({
    query: cleanQuery,
    limit: String(Math.min(limit, 100)), // S2 supports up to 100
    fields: FIELDS,
    // Use S2 default relevance ranking — sort=citationCount:desc returns
    // ANY high-cited paper matching individual words (e.g. "intelligence"
    // matches psychology papers), destroying search precision
  });

  if (yearFrom != null || yearTo != null) {
    const from = yearFrom ?? "";
    const to = yearTo ?? "";
    params.set("year", `${from}-${to}`);
  }

  await acquireS2Slot();

  const res = await fetchWithRetry(
    `${BASE_URL}/paper/search?${params}`,
    { headers: getHeaders() },
    { maxRetries: 2, baseDelayMs: 1200, maxDelayMs: 4000, retryOn: [429, 500, 502, 503], timeoutMs: 10000 }
  );

  if (!res.ok) {
    throw new Error(`Semantic Scholar API error: ${res.status}`);
  }

  const data = await res.json();
  const papers = (data.data ?? []).map(mapPaper);

  return {
    papers,
    total: (data.total as number) ?? papers.length,
    source: "semantic_scholar",
  };
}

// ─── Recommendations (NLP-based similar papers) ──

export async function getRecommendations(
  paperIds: string[],
  limit: number = 10
): Promise<UnifiedPaper[]> {
  if (paperIds.length === 0) return [];

  try {
    const res = await fetchWithRetry(`${REC_URL}/papers/?fields=${FIELDS}&limit=${limit}`, {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({ positivePaperIds: paperIds.slice(0, 5) }),
    });

    if (!res.ok) {
      console.error(`[s2-recommend] API error: ${res.status}`);
      return [];
    }

    const data = await res.json();
    return (data.recommendedPapers ?? []).map(mapPaper);
  } catch (err) {
    console.error("[s2-recommend] failed:", (err as Error).message);
    return [];
  }
}

// ─── Get citing papers (who cited this paper) ────

export async function getCitingPapers(
  paperId: string,
  limit: number = 10
): Promise<UnifiedPaper[]> {
  try {
    const res = await fetchWithRetry(
      `${BASE_URL}/paper/${paperId}/citations?fields=${FIELDS}&limit=${limit}`,
      { headers: getHeaders() }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.data ?? [])
      .filter((d: { citingPaper: Record<string, unknown> }) => d.citingPaper?.title)
      .map((d: { citingPaper: Record<string, unknown> }) => mapPaper(d.citingPaper));
  } catch {
    return [];
  }
}

// ─── Get referenced papers (what this paper cites) ──

export async function getReferencedPapers(
  paperId: string,
  limit: number = 10
): Promise<UnifiedPaper[]> {
  try {
    const res = await fetchWithRetry(
      `${BASE_URL}/paper/${paperId}/references?fields=${FIELDS}&limit=${limit}`,
      { headers: getHeaders() }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.data ?? [])
      .filter((d: { citedPaper: Record<string, unknown> }) => d.citedPaper?.title)
      .map((d: { citedPaper: Record<string, unknown> }) => mapPaper(d.citedPaper));
  } catch {
    return [];
  }
}

// ─── Get citation contexts (what other papers say ABOUT this paper) ─────

export async function getCitationContexts(
  paperId: string,
  limit: number = 5
): Promise<string[]> {
  try {
    await acquireS2Slot();
    const res = await fetchWithRetry(
      `${BASE_URL}/paper/${paperId}/citations?fields=contexts,title&limit=${limit}`,
      { headers: getHeaders() },
      { maxRetries: 0, baseDelayMs: 500, timeoutMs: 3500 }
    );
    if (!res.ok) return [];
    const data = await res.json();
    const contexts: string[] = [];
    for (const item of (data.data ?? [])) {
      const ctxs = item.contexts as string[] | undefined;
      if (ctxs) {
        for (const c of ctxs) {
          if (c.length > 50) contexts.push(c);
        }
      }
    }
    return contexts.slice(0, 10); // Max 10 citation context sentences
  } catch {
    return [];
  }
}

// ─── Get extended paper details (TLDR + contexts + references summary) ───

/** Accept only real Semantic Scholar 40-char hex IDs or DOIs (reject OpenAlex URLs etc.) */
function toS2PaperIdentifier(identifier: string): string | null {
  const clean = identifier.trim();
  if (!clean || clean.startsWith("http://") || clean.startsWith("https://")) return null;
  if (clean.startsWith("10.")) return `DOI:${encodeURIComponent(clean)}`;
  if (/^[0-9a-f]{40}$/i.test(clean)) return clean;
  return null;
}

export async function getExtendedPaperInfo(
  identifier: string // DOI or S2 40-char hex paper ID
): Promise<{ tldr?: string; abstract?: string; contexts: string[] } | null> {
  const s2Id = toS2PaperIdentifier(identifier);
  if (!s2Id) return null;

  try {
    await acquireS2Slot();
    const res = await fetchWithRetry(
      `${BASE_URL}/paper/${s2Id}?fields=abstract,tldr`,
      { headers: getHeaders() },
      { maxRetries: 0, baseDelayMs: 500, timeoutMs: 3500 }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const paperId = data.paperId as string | undefined;
    const tldr = (data.tldr as { text?: string })?.text;
    const abstract = data.abstract as string | undefined;

    // Fetch citation contexts (spaced via acquireS2Slot so zero 429 burst)
    const contexts = paperId ? await getCitationContexts(paperId, 5) : [];

    return { tldr, abstract, contexts };
  } catch {
    return null;
  }
}

// ─── Get paper details by DOI ─────────────────

export async function getPaperByDOI(doi: string): Promise<UnifiedPaper | null> {
  try {
    const res = await fetchWithRetry(
      `${BASE_URL}/paper/DOI:${encodeURIComponent(doi)}?fields=${FIELDS}`,
      { headers: getHeaders() }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return mapPaper(data);
  } catch {
    return null;
  }
}

// ─── Batch lookup by DOIs or titles ─────────────

const BATCH_FIELDS =
  "title,abstract,year,citationCount,referenceCount,authors,venue,externalIds,openAccessPdf,s2FieldsOfStudy,tldr";

/**
 * Batch lookup papers by DOI or title via S2 /paper/batch endpoint.
 * Returns a Map keyed by the input identifier (DOI or title).
 * Up to 500 IDs per call.
 */
export async function batchLookupS2(
  identifiers: Array<{ doi?: string; title: string; pdfUrl?: string; externalId?: string }>
): Promise<Map<string, UnifiedPaper>> {
  const results = new Map<string, UnifiedPaper>();
  if (identifiers.length === 0) return results;

  // S2 /paper/batch only supports structured IDs (DOI:, ARXIV:, CorpusId:, 40-char hex) —
  // NOT TITLE: (which always returns null). Filter to valid IDs so we don't waste slots.
  const lookupItems: Array<{ s2Id: string; orig: { doi?: string; title: string } }> = [];
  for (const id of identifiers) {
    if (id.doi) {
      lookupItems.push({ s2Id: `DOI:${id.doi}`, orig: id });
      continue;
    }
    const arxivFromExt = id.externalId?.match(/^arXiv:(\d{4}\.\d{4,5})/i)?.[1];
    const arxivFromUrl = id.pdfUrl?.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i)?.[1];
    const arxivId = arxivFromExt ?? arxivFromUrl;
    if (arxivId) {
      lookupItems.push({ s2Id: `ARXIV:${arxivId}`, orig: id });
    }
  }
  if (lookupItems.length === 0) return results;

  // S2 batch endpoint supports up to 500 IDs per call
  const BATCH_SIZE = 500;
  for (let i = 0; i < lookupItems.length; i += BATCH_SIZE) {
    const slice = lookupItems.slice(i, i + BATCH_SIZE);
    const batch = slice.map((x) => x.s2Id);

    try {
      await acquireS2Slot();
      const res = await fetchWithRetry(
        `${BASE_URL}/paper/batch?fields=${BATCH_FIELDS}`,
        {
          method: "POST",
          headers: getHeaders(),
          body: JSON.stringify({ ids: batch }),
        },
        { maxRetries: 1, baseDelayMs: 1000, retryOn: [429, 500, 502, 503], timeoutMs: 10000 }
      );

      if (!res.ok) {
        console.error(`[s2-batch] API error: ${res.status}`);
        continue;
      }

      const data = (await res.json()) as Array<Record<string, unknown> | null>;

      for (let j = 0; j < data.length; j++) {
        const paper = data[j];
        if (!paper || !paper.title) continue;

        const mapped = mapPaper(paper);
        const orig = slice[j].orig;
        // Key by DOI (lowercased) and by normalized title for lookup
        if (orig.doi) {
          results.set(orig.doi.toLowerCase(), mapped);
        }
        const titleKey = orig.title
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fff]/g, "")
          .slice(0, 80);
        if (titleKey.length >= 20) {
          results.set(titleKey, mapped);
        }
      }

      console.log(`[s2-batch] Enriched ${results.size} papers from batch of ${batch.length}`);
    } catch (err) {
      console.error("[s2-batch] failed:", (err as Error).message);
    }
  }

  return results;
}
