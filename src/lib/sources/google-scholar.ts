/**
 * Google Scholar search — dual provider with automatic fallback:
 *   1. Serper.dev (preferred — 2500 free credits, $0.001/call)
 *   2. SerpAPI (fallback — 100 free credits, $50/5000)
 *
 * Serper endpoint: POST https://google.serper.dev/scholar
 * Serper response: { organic: [{ title, link, snippet, year, citedBy, publicationInfo }] }
 *
 * SerpAPI endpoint: GET https://serpapi.com/search.json?engine=google_scholar
 * SerpAPI response: { organic_results: [{ title, link, snippet, publication_info, inline_links }] }
 */
import type { UnifiedPaper, SearchOptions, SearchResult } from "./types";
import { getEnv } from "@/lib/env";
import { fetchWithRetry } from "@/lib/retry-fetch";

// Track quota exhaustion per provider with cooldown
const exhausted: Record<string, number> = {}; // value = timestamp when exhausted
const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes cooldown before retrying

function isExhausted(key: string): boolean {
  const ts = exhausted[key];
  if (!ts) return false;
  if (Date.now() - ts > COOLDOWN_MS) {
    delete exhausted[key]; // cooldown expired, allow retry
    return false;
  }
  return true;
}

function markExhausted(key: string) {
  exhausted[key] = Date.now();
}

export async function searchGoogleScholar(
  options: SearchOptions
): Promise<SearchResult> {
  // Try Serper first, then SerpAPI
  const serperKey = getEnv("SERPER_API_KEY");
  const serpApiKey = getEnv("SERPAPI_KEY");

  if (serperKey && !isExhausted("serper")) {
    try {
      return await searchViaSerper(options, serperKey);
    } catch (err) {
      console.error("[google-scholar] Serper failed:", (err as Error).message);
      // Fall through to SerpAPI
    }
  }

  if (serpApiKey && !isExhausted("serpapi")) {
    try {
      return await searchViaSerpAPI(options, serpApiKey);
    } catch (err) {
      console.error("[google-scholar] SerpAPI failed:", (err as Error).message);
      throw err;
    }
  }

  throw new Error("Google Scholar 不可用 — 请配置 SERPER_API_KEY 或 SERPAPI_KEY");
}

// ─── Serper.dev ────────────────────────────────────

/** Google Scholar silently drops or returns 0-2 results on queries > ~260 chars. */
function capScholarQuery(q: string, maxLen = 250): string {
  const trimmed = q.trim();
  if (trimmed.length <= maxLen) return trimmed;
  // Prefer cutting cleanly at an OR boundary
  const parts = trimmed.split(/\s+OR\s+/);
  if (parts.length > 1) {
    let out = "";
    for (const part of parts) {
      const next = out ? `${out} OR ${part}` : part;
      if (next.length > maxLen) break;
      out = next;
    }
    if (out.length >= 20) return out;
  }
  return trimmed.slice(0, maxLen).replace(/\s+\S*$/, "").trim();
}

async function searchViaSerper(
  options: SearchOptions,
  apiKey: string
): Promise<SearchResult> {
  const { query, limit = 100, yearFrom, yearTo } = options;
  const safeQuery = capScholarQuery(query, 250);
  const NUM_PER_PAGE = 10; // Serper Scholar returns max 10 per page
  const totalPages = Math.min(Math.ceil(limit / NUM_PER_PAGE), 10); // up to 10 pages = 100 results
  const deadline = Date.now() + 18_000;

  // Probe page 1 first to verify quota & check if results are sparse
  // Note: throws on Serper quota/auth failure so searchGoogleScholar falls back to SerpAPI
  const page1 = await fetchSerperPage(safeQuery, apiKey, NUM_PER_PAGE, 1, yearFrom, yearTo, true);
  if (!page1 || page1.length === 0) return { papers: [], total: 0, source: "google_scholar" };

  const allPapers: UnifiedPaper[] = [...page1];

  // Fetch remaining pages in parallel batches of 4 (~7x faster than sequential)
  if (totalPages > 1 && page1.length >= NUM_PER_PAGE - 2) {
    const BATCH_SIZE = 4;
    for (let start = 2; start <= totalPages; start += BATCH_SIZE) {
      if (Date.now() >= deadline) break;
      const pageNums: number[] = [];
      for (let p = start; p < start + BATCH_SIZE && p <= totalPages; p++) {
        pageNums.push(p);
      }
      const batchResults = await Promise.all(
        pageNums.map((pageNum) =>
          fetchSerperPage(safeQuery, apiKey, NUM_PER_PAGE, pageNum, yearFrom, yearTo).catch(() => null)
        )
      );
      let sparse = false;
      for (const page of batchResults) {
        if (!page || page.length === 0) {
          sparse = true;
          continue;
        }
        allPapers.push(...page);
        if (page.length < NUM_PER_PAGE - 2) sparse = true;
      }
      if (sparse) break;
    }
  }

  console.log(`[google-scholar] Serper returned ${allPapers.length} papers for "${safeQuery.slice(0, 60)}"`);
  return { papers: allPapers, total: allPapers.length, source: "google_scholar" };
}

async function fetchSerperPage(
  q: string,
  apiKey: string,
  num: number,
  pageNum: number,  // 1-indexed page number
  yearFrom?: number,
  yearTo?: number,
  throwOnQuotaError = false
): Promise<UnifiedPaper[] | null> {
  const body: Record<string, unknown> = { q, num };
  if (pageNum > 1) body.page = pageNum;
  if (yearFrom != null) body.as_ylo = yearFrom;
  if (yearTo != null) body.as_yhi = yearTo;

  const res = await fetchWithRetry(
    "https://google.serper.dev/scholar",
    {
      method: "POST",
      headers: {
        "X-API-KEY": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
    { maxRetries: 1, baseDelayMs: 1000, timeoutMs: 8000, retryOn: [429, 503] }
  );

  if (res.status === 400 || res.status === 402 || res.status === 403 || res.status === 429) {
    const errBody = await res.text().catch(() => "");
    const isQuotaOrAuth =
      res.status === 402 ||
      res.status === 403 ||
      res.status === 429 ||
      /credit|quota|balance|unauthori|invalid.*key|limit/i.test(errBody);
    if (isQuotaOrAuth) {
      markExhausted("serper");
      console.warn(`[google-scholar] Serper exhausted/unauthorized (HTTP ${res.status}): ${errBody.slice(0, 120)}`);
      if (throwOnQuotaError) {
        throw new Error(`Serper quota/auth error (HTTP ${res.status})`);
      }
    }
    return null;
  }
  if (!res.ok) return null;

  const data = await res.json();
  if (
    data.message?.includes("Unauthorized") ||
    /credit|quota|balance/i.test(String(data.message ?? "")) ||
    data.statusCode === 403 ||
    data.statusCode === 400
  ) {
    markExhausted("serper");
    if (throwOnQuotaError) {
      throw new Error(`Serper error: ${data.message ?? data.statusCode}`);
    }
    return null;
  }

  return (data.organic ?? []).map(
    (r: Record<string, unknown>) => {
      const pubInfo = r.publicationInfo as string | undefined;
      const authors = parseAuthorString(pubInfo);
      const venue = extractVenue(pubInfo);
      const rawYear = (r.year as number | undefined) ?? extractYear(pubInfo);
      // Validate year — Serper sometimes returns arXiv ID prefix (e.g., 2110) as year
      const year = rawYear && rawYear >= 1900 && rawYear <= new Date().getFullYear() + 1 ? rawYear : extractYear(pubInfo);

      return {
        title: r.title as string,
        abstract: r.snippet as string | undefined,
        authors: authors.map((name) => ({ name })),
        year,
        venue,
        citationCount: (r.citedBy as number) ?? 0,
        referenceCount: 0,
        doi: extractDOI(r.link as string | undefined),
        externalId: undefined,
        source: "google_scholar" as const,
        pdfUrl: r.link as string | undefined,
        openAccessPdf: undefined,
        fieldsOfStudy: undefined,
      };
    }
  );
}

// ─── SerpAPI (fallback) ───────────────────────────

async function searchViaSerpAPI(
  options: SearchOptions,
  apiKey: string
): Promise<SearchResult> {
  const { query, limit = 100, yearFrom, yearTo } = options;
  const safeQuery = capScholarQuery(query, 250);
  const NUM_PER_PAGE = 20; // SerpAPI Scholar max = 20 per page
  // Cap at 3 pages (60 papers per GS lane = up to 120 across GS精确+GS广度) to balance recall & free monthly credits
  const totalPages = Math.min(Math.ceil(limit / NUM_PER_PAGE), 3);
  const deadline = Date.now() + 18_000;

  const fetchSerpPage = async (pageNum: number): Promise<UnifiedPaper[]> => {
    const params = new URLSearchParams({
      engine: "google_scholar",
      q: safeQuery,
      api_key: apiKey,
      num: String(NUM_PER_PAGE),
      start: String(pageNum * NUM_PER_PAGE),
      hl: "en",
    });
    if (yearFrom != null) params.set("as_ylo", String(yearFrom));
    if (yearTo != null) params.set("as_yhi", String(yearTo));

    const res = await fetchWithRetry(
      `https://serpapi.com/search.json?${params}`,
      {},
      { maxRetries: 1, baseDelayMs: 1500, timeoutMs: 12000, retryOn: [429, 503] }
    );

    if (!res.ok) {
      if (pageNum === 0) throw new Error(`SerpAPI error: ${res.status}`);
      return [];
    }

    const data = await res.json();

    if (data.error?.includes("run out of searches") || data.error?.includes("Invalid API key")) {
      markExhausted("serpapi");
      if (pageNum === 0) throw new Error("SerpAPI quota exhausted");
      return [];
    }

    return (data.organic_results ?? []).map(
      (r: Record<string, unknown>) => {
        const pubInfo = r.publication_info as {
          summary?: string;
          authors?: Array<{ name: string; author_id?: string }>;
        } | undefined;

        const inlineLinks = r.inline_links as {
          cited_by?: { total?: number; link?: string };
          versions?: { total?: number; link?: string };
          cached_page_link?: string;
        } | undefined;

        const resources = r.resources as Array<{
          file_format?: string;
          link?: string;
        }> | undefined;

        const authors = pubInfo?.authors?.length
          ? pubInfo.authors.map((a) => ({ name: a.name, authorId: a.author_id }))
          : parseAuthorString(pubInfo?.summary).map((name) => ({ name }));

        const venue = extractVenue(pubInfo?.summary);
        const year = extractYear(pubInfo?.summary);

        const pdfResource = resources?.find(
          (res) => res.file_format === "PDF" || res.link?.endsWith(".pdf")
        );

        return {
          title: r.title as string,
          abstract: r.snippet as string | undefined,
          authors,
          year,
          venue,
          citationCount: inlineLinks?.cited_by?.total ?? 0,
          referenceCount: 0,
          doi: extractDOI(r.link as string | undefined),
          externalId: r.result_id as string,
          source: "google_scholar" as const,
          pdfUrl: pdfResource?.link ?? (r.link as string | undefined),
          openAccessPdf: pdfResource?.link,
          fieldsOfStudy: undefined,
        };
      }
    );
  };

  // Fetch page 0 first; if full page returned and within deadline, fetch remaining pages in parallel
  const page0 = await fetchSerpPage(0);
  const allPapers: UnifiedPaper[] = [...page0];

  if (totalPages > 1 && page0.length >= NUM_PER_PAGE - 5 && Date.now() < deadline) {
    const restPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 1);
    const restResults = await Promise.all(restPages.map((p) => fetchSerpPage(p).catch(() => [])));
    for (const batch of restResults) {
      allPapers.push(...batch);
    }
  }

  console.log(`[google-scholar] SerpAPI returned ${allPapers.length} papers for "${safeQuery.slice(0, 60)}"`);

  return {
    papers: allPapers,
    total: allPapers.length,
    source: "google_scholar",
  };
}

// ─── Shared helpers ───────────────────────────────

function parseAuthorString(summary?: string): string[] {
  if (!summary) return [];
  const authorPart = summary.split(" - ")[0];
  if (!authorPart) return [];
  return authorPart
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !/^\d{4}$/.test(s) && s.length < 40);
}

function extractYear(summary?: string): number | undefined {
  if (!summary) return undefined;
  const match = summary.match(/\b(19|20)\d{2}\b/);
  return match ? parseInt(match[0]) : undefined;
}

function extractVenue(summary?: string): string | undefined {
  if (!summary) return undefined;
  const parts = summary.split(" - ");
  if (parts.length < 2) return undefined;
  const journalPart = parts[1];
  const cleaned = journalPart?.replace(/,?\s*\d{4}\s*$/, "").trim();
  return cleaned || undefined;
}

function extractDOI(link?: string): string | undefined {
  if (!link) return undefined;
  const doiMatch = link.match(/doi\.org\/(.+?)(?:\?|$)/);
  return doiMatch ? doiMatch[1] : undefined;
}
