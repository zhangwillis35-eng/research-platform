import type { UnifiedPaper, SearchOptions, SearchResult } from "./types";
import { searchSemanticScholar, batchLookupS2 } from "./semantic-scholar";
import { searchOpenAlex, searchOpenAlexTopVenues, batchLookupOpenAlexAbstracts, appendOpenAlexAuth } from "./openalex";
import { searchGoogleScholar } from "./google-scholar";
import { searchArxiv } from "./arxiv";
import { searchCORE } from "./core";
import { searchWoS } from "./wos";
import { searchPubMed, searchPubMedTopJournals } from "./pubmed";
import { searchDBLP } from "./dblp";
import { searchBioRxiv } from "./biorxiv";
import { searchCrossRef } from "./crossref-search";
import { getJournalRanking } from "./journal-rankings";
import { getJournalMetadata, batchEnrichJournals } from "./journal-metadata";
import { batchFindOpenAccess } from "./unpaywall";
import { getEnv } from "@/lib/env";
import { fetchFullText } from "@/lib/research/fulltext-fetcher";
import { fetchWithRetry } from "@/lib/retry-fetch";
import {
  cleanVenueName,
  getVenueAuthorityTier,
  isPreprintVenue,
} from "@/lib/research/paper-ranking";

// Google Scholar is PRIMARY but costs SerpAPI credits; others are free
const DEFAULT_SOURCES: Array<UnifiedPaper["source"]> = [
  "google_scholar",  // Primary: best coverage, costs SerpAPI credits
  "semantic_scholar", // Free: citation data, open access PDFs, abstracts
  "openalex",         // Free: journal metrics, full metadata, abstracts
];

// Free-only sources (no SerpAPI cost)
const FREE_SOURCES: Array<UnifiedPaper["source"]> = [
  "semantic_scholar",
  "openalex",
];

/** Cap any external API call so one slow/hung source never stalls the entire search */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeoutPromise,
  ]);
}

/**
 * Search-only mode: just fetch + dedup, no enrichment.
 * Used by smartSearch to avoid repeated enrichment per query.
 */
export async function searchAllSourcesRaw(
  options: SearchOptions & { freeOnly?: boolean }
): Promise<{ papers: UnifiedPaper[]; results: SearchResult[] }> {
  const sources = options.freeOnly
    ? FREE_SOURCES
    : (options.sources ?? DEFAULT_SOURCES);

  // Skip extra sources when caller narrows `sources` or sets `freeOnly`
  // (smartSearch calls searchExtraSources() explicitly once in parallel).
  const skipExtras = !!options.sources || !!options.freeOnly;

  const emptyResult = (source: UnifiedPaper["source"]): SearchResult => ({
    papers: [],
    total: 0,
    source,
  });

  const promises: Promise<SearchResult[]>[] = [
    Promise.all(
      sources.map((source) =>
        withTimeout(
          searchBySource(source, options).catch((err) => {
            console.error(`[${source}] search failed:`, err.message);
            return emptyResult(source);
          }),
          22000,
          emptyResult(source)
        )
      )
    ),
  ];

  // Extra sources — only for non-freeOnly calls when not explicitly narrowed.
  if (!skipExtras && !options.freeOnly) {
    promises.push(fetchExtraSourcesList(options));
  }

  const [results, extras] = await Promise.all(promises);

  if (extras) {
    for (const r of extras) {
      if (r.papers.length > 0) results.push(r);
    }
  }

  const allPapers = results.flatMap((r) => r.papers);
  const deduplicated = deduplicatePapers(allPapers);

  return { papers: deduplicated, results };
}

async function fetchExtraSourcesList(
  options: SearchOptions & { altTerms?: string[] }
): Promise<SearchResult[]> {
  const fallbackOa: SearchResult = { papers: [], total: 0, source: "openalex" };
  const pubmedTerms = (options.altTerms && options.altTerms.length > 0)
    ? options.altTerms
    : [options.query];
  // Build clean OR query for PubMed so both noun & adjective variants match (e.g. "AI sycophancy" OR "sycophantic AI")
  const pubmedOrQuery = [...new Set(
    pubmedTerms
      .map((t) => t.replace(/[()"]/g, "").trim())
      .filter((t) => t.length >= 2)
  )]
    .slice(0, 3)
    .map((t) => (t.includes(" ") ? `"${t}"` : t))
    .join(" OR ") || options.query;

  return Promise.all([
    withTimeout(searchArxiv({ ...options, limit: Math.min(options.limit ?? 15, 20) }).catch(() => fallbackOa), 8000, fallbackOa),
    withTimeout(searchCORE(options.query, Math.min(options.limit ?? 10, 15)).catch(() => fallbackOa), 8000, fallbackOa),
    withTimeout(searchWoS(options.query, Math.min(options.limit ?? 10, 15)).catch(() => fallbackOa), 8000, fallbackOa),
    // Targeted search for Nature/Science/top-tier journals (OpenAlex + free unlimited PubMed flagship sweep)
    withTimeout(
      searchOpenAlexTopVenues(options.query, {
        yearFrom: options.yearFrom,
        yearTo: options.yearTo,
        limit: 20,
      }).then((papers) => ({
        papers, total: papers.length, source: "openalex" as const,
      })).catch(() => fallbackOa),
      8000,
      fallbackOa
    ),
    withTimeout(
      searchPubMedTopJournals(pubmedTerms, {
        limit: 15,
        yearFrom: options.yearFrom,
        yearTo: options.yearTo,
      }).catch(() => fallbackOa),
      8000,
      fallbackOa
    ),
    // PubMed — biomedical + multidisciplinary Science/Nature/PNAS papers
    withTimeout(searchPubMed({ query: pubmedOrQuery, limit: 15, yearFrom: options.yearFrom, yearTo: options.yearTo }).catch(() => fallbackOa), 8000, fallbackOa),
    // DBLP — CS/IS papers
    withTimeout(searchDBLP(options.query, 15).catch(() => fallbackOa), 8000, fallbackOa),
    // bioRxiv/medRxiv — preprints
    withTimeout(searchBioRxiv(options.query, 10).catch(() => fallbackOa), 8000, fallbackOa),
    // CrossRef — authoritative DOI/metadata
    withTimeout(searchCrossRef({ query: options.query, limit: 20, yearFrom: options.yearFrom, yearTo: options.yearTo }).catch(() => fallbackOa), 8000, fallbackOa),
  ]);
}

/**
 * Search supplementary academic sources in parallel (arXiv, Top Venues, PubMed Flagships,
 * CrossRef, PubMed, DBLP, bioRxiv, CORE, WoS). Invoked once per smartSearch run alongside
 * Google Scholar / OpenAlex / Semantic Scholar.
 */
export async function searchExtraSources(
  options: SearchOptions & { altTerms?: string[] }
): Promise<{ papers: UnifiedPaper[]; results: SearchResult[] }> {
  const extras = await fetchExtraSourcesList(options);
  const nonEmpty = extras.filter((r) => r.papers.length > 0);
  const deduplicated = deduplicatePapers(nonEmpty.flatMap((r) => r.papers));
  return { papers: deduplicated, results: nonEmpty };
}

/**
 * Enrich a batch of deduplicated papers with journal rankings,
 * abstracts (4-pass pipeline), and open access links.
 * Should be called ONCE on the final merged set, not per-query.
 */
export async function enrichPapersBatch(papers: UnifiedPaper[]): Promise<UnifiedPaper[]> {
  // Step 1: Journal rankings (sync, fast)
  const enriched = enrichPapers(papers);

  // Step 1.5: S2 cross-enrichment + Journal metadata — run IN PARALLEL with tight timeouts
  // Include citationCount === 0 so PubMed/CrossRef flagship articles backfill real S2 citation counts + OA PDFs
  const needS2Enrichment = enriched.filter(
    (p) => !p.abstract || p.abstract.length < 150 || !p.doi || !p.openAccessPdf || p.citationCount === 0
  );
  const unknownVenues = [...new Set(
    enriched.filter((p) => p.venue && !p.journalMeta?.impactFactor).map((p) => p.venue!)
  )];

  const [s2Map, oaMetrics] = await Promise.all([
    needS2Enrichment.length > 0
      ? withTimeout(
          batchLookupS2(
            needS2Enrichment.map((p) => ({ doi: p.doi, title: p.title }))
          ).catch((err) => {
            console.error("[aggregator] S2 cross-enrichment failed:", (err as Error).message);
            return new Map<string, UnifiedPaper>();
          }),
          6000,
          new Map<string, UnifiedPaper>()
        )
      : Promise.resolve(new Map<string, UnifiedPaper>()),
    unknownVenues.length > 0
      ? withTimeout(
          batchEnrichJournals(unknownVenues).catch(() => new Map<string, { impactFactor?: number }>()),
          6000,
          new Map<string, { impactFactor?: number }>()
        )
      : Promise.resolve(new Map<string, { impactFactor?: number }>()),
  ]);

  if (s2Map.size > 0) {
    for (const paper of needS2Enrichment) {
      const byDoi = paper.doi ? s2Map.get(paper.doi.toLowerCase()) : undefined;
      const titleKey = paper.title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]/g, "")
        .slice(0, 80);
      const s2 = byDoi || (titleKey.length >= 20 ? s2Map.get(titleKey) : undefined);

      if (s2) {
        if (s2.abstract && s2.abstract.length > (paper.abstract?.length ?? 0)) {
          paper.abstract = s2.abstract;
        }
        // Preserve S2 AI TL;DR from the single batch call for downstream relevance scoring
        const s2Tldr = (s2.rawMetadata as { tldr?: { text?: string } } | undefined)?.tldr?.text;
        if (s2Tldr) {
          (paper as unknown as Record<string, unknown>)._tldr = s2Tldr;
        }
        if (!paper.doi && s2.doi) paper.doi = s2.doi;
        if (!paper.openAccessPdf && s2.openAccessPdf) paper.openAccessPdf = s2.openAccessPdf;
        if (!paper.pdfUrl && s2.pdfUrl) paper.pdfUrl = s2.pdfUrl;
        if (!paper.externalId && s2.externalId) paper.externalId = s2.externalId;
        if (!paper.fieldsOfStudy && s2.fieldsOfStudy) paper.fieldsOfStudy = s2.fieldsOfStudy;
        if (s2.referenceCount > paper.referenceCount) paper.referenceCount = s2.referenceCount;
        if (s2.citationCount > paper.citationCount) paper.citationCount = s2.citationCount;
      }
    }
    console.log(`[aggregator] S2 cross-enrichment complete: ${s2Map.size} matches`);
  }

  // Step 2: Abstract pipeline + Unpaywall — IN PARALLEL with 7s overall cap
  const needAbstract = enriched.filter(
    (p) => !p.abstract || p.abstract.includes("…") || p.abstract.includes("...") || p.abstract.length < 150
  );

  const doisNeedingPdf = enriched.filter((p) => p.doi && !p.openAccessPdf).map((p) => p.doi!);

  const [, unpaywallResults] = await Promise.all([
    withTimeout(enrichAbstracts(needAbstract), 7000, undefined),
    doisNeedingPdf.length > 0
      ? withTimeout(
          batchFindOpenAccess(doisNeedingPdf.slice(0, 30)).catch(
            () => new Map<string, { isOpenAccess: boolean; oaUrl?: string }>()
          ),
          7000,
          new Map<string, { isOpenAccess: boolean; oaUrl?: string }>()
        )
      : Promise.resolve(new Map<string, { isOpenAccess: boolean; oaUrl?: string }>()),
  ]);

  // Apply journal metrics
  for (const paper of enriched) {
    if (paper.venue && oaMetrics.has(paper.venue) && !paper.journalMeta?.impactFactor) {
      const extra = oaMetrics.get(paper.venue)!;
      if (paper.journalMeta) {
        paper.journalMeta.impactFactor = paper.journalMeta.impactFactor ?? extra.impactFactor;
      }
    }
  }

  // Apply Unpaywall results
  for (const paper of enriched) {
    if (paper.doi && unpaywallResults.has(paper.doi)) {
      const oa = unpaywallResults.get(paper.doi)!;
      if (oa.isOpenAccess && oa.oaUrl) {
        paper.openAccessPdf = paper.openAccessPdf ?? oa.oaUrl;
        paper.unpaywallUrl = oa.oaUrl;
      }
    }
  }

  return enriched;
}

/**
 * Abstract enrichment: passes 1-3 run concurrently, pass 4 (Google Scholar) runs after.
 */
async function enrichAbstracts(needAbstract: UnifiedPaper[]): Promise<void> {
  if (needAbstract.length === 0) return;

  const enrichDeadline = Date.now() + 6500;
  const s2ApiKey = getEnv("SEMANTIC_SCHOLAR_API_KEY");

  // Passes 1-3: CrossRef + Semantic Scholar + OpenAlex — ALL IN PARALLEL
  await Promise.all([
    // Pass 1: CrossRef (DOI-based)
    Promise.all(
      needAbstract.filter((p) => p.doi).slice(0, 40).map(async (paper) => {
        try {
          const res = await fetch(
            `https://api.crossref.org/works/${encodeURIComponent(paper.doi!)}`,
            {
              signal: AbortSignal.timeout(5000),
              headers: { "User-Agent": "ScholarFlow/1.0 (mailto:scholarflow@research.app)" },
            }
          );
          if (!res.ok) return;
          const data = await res.json();
          const crAbstract = data.message?.abstract;
          if (crAbstract && crAbstract.length > (paper.abstract?.length ?? 0)) {
            paper.abstract = crAbstract.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          }
        } catch { /* skip */ }
      })
    ),

    // Pass 2: Semantic Scholar batch API (1 request per 500 papers, not 1 per paper)
    (async () => {
      const s2Papers = needAbstract.filter((p) => p.doi).slice(0, 40);
      if (s2Papers.length === 0) return;
      try {
        const headers: HeadersInit = { "Content-Type": "application/json" };
        if (s2ApiKey) headers["x-api-key"] = s2ApiKey;
        const res = await fetchWithRetry(
          "https://api.semanticscholar.org/graph/v1/paper/batch",
          {
            method: "POST",
            headers,
            signal: AbortSignal.timeout(5000),
            body: JSON.stringify({
              ids: s2Papers.map((p) => `DOI:${p.doi}`),
              fields: "abstract,tldr",
            }),
          },
          { maxRetries: 0, baseDelayMs: 500 },
        );
        if (!res.ok) return;
        const results: (Record<string, unknown> | null)[] = await res.json();
        for (let i = 0; i < results.length; i++) {
          const data = results[i];
          if (!data) continue;
          const s2Abstract = data.abstract as string | undefined;
          const s2Tldr = (data.tldr as { text?: string } | undefined)?.text;
          if (s2Tldr) {
            (s2Papers[i] as unknown as Record<string, unknown>)._tldr = s2Tldr;
          }
          const best = s2Abstract ?? s2Tldr;
          if (best && best.length > (s2Papers[i].abstract?.length ?? 0)) {
            s2Papers[i].abstract = best;
          }
        }
      } catch { /* skip */ }
    })(),

    // Pass 3: OpenAlex — batch DOI filter (up to 50 papers in 1 call costing 1 credit,
    // exact DOI match!) + at most 3 high-citation no-DOI title lookups (avoids burning
    // 250 OpenAlex daily credits per search while achieving higher abstract coverage).
    (async () => {
      const withDoi = needAbstract.filter((p) => p.doi);
      if (withDoi.length > 0) {
        try {
          const oaAbsMap = await batchLookupOpenAlexAbstracts(
            withDoi.slice(0, 100).map((p) => p.doi!)
          );
          for (const paper of withDoi) {
            const key = paper.doi!.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase();
            const oaAbstract = oaAbsMap.get(key);
            if (oaAbstract && oaAbstract.length > (paper.abstract?.length ?? 0)) {
              paper.abstract = oaAbstract;
            }
          }
        } catch { /* skip */ }
      }

      const noDoiTop = needAbstract
        .filter((p) => !p.doi && (!p.abstract || p.abstract.length < 100))
        .sort((a, b) => b.citationCount - a.citationCount)
        .slice(0, 3);

      await Promise.all(
        noDoiTop.map(async (paper) => {
          try {
            const params = new URLSearchParams({
              search: paper.title.slice(0, 120),
              per_page: "1",
              select: "abstract_inverted_index,title",
            });
            appendOpenAlexAuth(params);
            const res = await fetch(`https://api.openalex.org/works?${params}`, {
              signal: AbortSignal.timeout(5000),
            });
            if (!res.ok) return;
            const data = await res.json();
            const work = data.results?.[0];
            if (!work?.abstract_inverted_index) return;
            const entries: [string, number[]][] = Object.entries(work.abstract_inverted_index);
            const words: string[] = [];
            for (const [word, positions] of entries) {
              for (const pos of positions as number[]) words[pos] = word;
            }
            const oaAbstract = words.join(" ").trim();
            if (oaAbstract.length > (paper.abstract?.length ?? 0)) {
              paper.abstract = oaAbstract;
            }
          } catch { /* skip */ }
        })
      );
    })(),

    // Pass 4: Springer direct HTML access (Springer doesn't block server fetch)
    // Other publishers (Elsevier/Wiley/T&F) return 403 — don't waste time on them
    Promise.all(
      needAbstract
        .filter((p) => p.doi && p.doi.startsWith("10.1007/")) // Springer DOIs only
        .slice(0, 12)
        .map(async (paper) => {
          try {
            const res = await fetch(`https://link.springer.com/article/${paper.doi}`, {
              headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", Accept: "text/html" },
              redirect: "follow",
              signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) return;
            const html = await res.text();
            const abstractMatch = html.match(
              /<div[^>]*class="[^"]*(?:abstract|Abstract)[^"]*"[^>]*>([\s\S]*?)<\/div>/i
            ) ?? html.match(
              /<section[^>]*(?:id|class)="[^"]*(?:abstract|Abstract)[^"]*"[^>]*>([\s\S]*?)<\/section>/i
            );
            if (abstractMatch) {
              const extracted = abstractMatch[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
              if (extracted.length > (paper.abstract?.length ?? 0) && extracted.length > 100) {
                paper.abstract = extracted;
              }
            }
          } catch { /* skip */ }
        })
    ),
  ]);

  // Pass 5: Full-text fetcher — last resort for papers STILL missing abstracts
  // Only run while within the enrichment time budget so abandoned fetchFullText
  // workers don't keep firing background HTTP/GROBID requests after enrich returns.
  const finalNeedAbstract =
    Date.now() < enrichDeadline - 1500
      ? needAbstract.filter((p) => !p.abstract || p.abstract.length < 100).slice(0, 6)
      : [];

  if (finalNeedAbstract.length > 0) {
    // Run with concurrency limit to avoid overwhelming external services
    const queue = [...finalNeedAbstract];
    const CONCURRENCY = 4;

    async function worker() {
      while (queue.length > 0 && Date.now() < enrichDeadline) {
        const paper = queue.shift();
        if (!paper) break;
        try {
          const result = await fetchFullText({
            doi: paper.doi,
            openAccessPdf: paper.openAccessPdf,
            unpaywallUrl: paper.unpaywallUrl,
            title: paper.title,
          });
          if (result && result.text.length > 100) {
            // Extract first ~1500 chars as abstract (usually the abstract + intro)
            const text = result.text;
            // Try to find abstract section boundary
            const abstractEnd = text.match(/\b(?:introduction|1\.\s|keywords|key\s*words)\b/i);
            const abstractText = abstractEnd
              ? text.slice(0, abstractEnd.index).trim()
              : text.slice(0, 1500).trim();

            if (abstractText.length > (paper.abstract?.length ?? 0)) {
              paper.abstract = abstractText.slice(0, 2000);
              paper.openAccessPdf = paper.openAccessPdf ?? (paper.doi ? `https://doi.org/${paper.doi}` : undefined);
            }
          }
        } catch { /* skip */ }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, finalNeedAbstract.length) }, () => worker()));
  }
}

/**
 * Full pipeline: search + enrich. Used by direct API calls (/api/papers/search).
 */
export async function searchAllSources(
  options: SearchOptions
): Promise<{ papers: UnifiedPaper[]; results: SearchResult[] }> {
  const { papers: raw, results } = await searchAllSourcesRaw(options);
  const enriched = await enrichPapersBatch(raw);
  return { papers: enriched, results };
}

export function enrichPapers(papers: UnifiedPaper[]): UnifiedPaper[] {
  return papers.map((paper) => {
    const cleanedVenue = paper.venue ? cleanVenueName(paper.venue) : undefined;
    const venueForLookup = cleanedVenue || paper.venue;
    const ranking = getJournalRanking(venueForLookup);
    const journalMeta = getJournalMetadata(venueForLookup);

    // Build badges — UTD24/FT50 first, then classification badges
    const badges: string[] = [];
    if (ranking.utd24) badges.push("UTD24");
    if (ranking.ft50) badges.push("FT50");
    if (journalMeta.absRating) badges.push(`ABS ${journalMeta.absRating}`);
    if (journalMeta.ssci) badges.push("SSCI");
    if (journalMeta.sci) badges.push("SCI");
    if (journalMeta.cssci) badges.push("CSSCI");
    if (journalMeta.pkuCore && !journalMeta.cssci) badges.push("北大核心");
    if (journalMeta.jcrQuartile) badges.push(`JCR ${journalMeta.jcrQuartile}`);
    if (journalMeta.sjrQuartile) badges.push(`SJR ${journalMeta.sjrQuartile}`);
    if (journalMeta.abdcRating) badges.push(`ABDC ${journalMeta.abdcRating}`);
    if (journalMeta.ccfRating) badges.push(`CCF ${journalMeta.ccfRating}`);
    if (journalMeta.casZone) badges.push(`中科院${journalMeta.casZone}`);
    if (journalMeta.fms) badges.push("FMS");
    if (journalMeta.conference) {
      badges.push(`${journalMeta.conference.tier}会议`);
    }
    // arXiv preprint detection
    if (venueForLookup?.toLowerCase().startsWith("arxiv")) {
      badges.push("arXiv");
    }

    return {
      ...paper,
      venue: venueForLookup,
      journalRanking: { ...ranking, badges },
      journalMeta,
      connectedPapersUrl: paper.doi
        ? `https://www.connectedpapers.com/api/redirect/doi/${encodeURIComponent(paper.doi)}`
        : paper.title
          ? `https://www.connectedpapers.com/search?q=${encodeURIComponent(paper.title)}`
          : undefined,
    };
  });
}

function searchBySource(
  source: UnifiedPaper["source"],
  options: SearchOptions
): Promise<SearchResult> {
  switch (source) {
    case "semantic_scholar":
      return searchSemanticScholar(options);
    case "openalex":
      return searchOpenAlex(options);
    case "google_scholar":
      return searchGoogleScholar(options);
    default:
      return Promise.resolve({ papers: [], total: 0, source });
  }
}

function deduplicatePapers(papers: UnifiedPaper[]): UnifiedPaper[] {
  const byKey = new Map<string, UnifiedPaper>();
  const keyAlias = new Map<string, string>();

  for (const paper of papers) {
    const doiKey = paper.doi
      ? `doi:${paper.doi.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")}`
      : null;
    const titleKey = getDeduplicationKey(paper);

    const doiMatch = doiKey ? keyAlias.get(doiKey) : undefined;
    const titleMatch = keyAlias.get(titleKey);

    if (!doiMatch && !titleMatch) {
      const storeKey = doiKey ?? titleKey;
      byKey.set(storeKey, paper);
      if (doiKey) keyAlias.set(doiKey, storeKey);
      keyAlias.set(titleKey, storeKey);
    } else if (doiMatch && titleMatch && doiMatch !== titleMatch) {
      const a = byKey.get(doiMatch);
      const b = byKey.get(titleMatch);
      let merged = paper;
      if (a) merged = mergePapers(a, merged);
      if (b) merged = mergePapers(b, merged);
      byKey.set(doiMatch, merged);
      byKey.delete(titleMatch);
      for (const [k, v] of keyAlias.entries()) {
        if (v === titleMatch) keyAlias.set(k, doiMatch);
      }
      if (doiKey) keyAlias.set(doiKey, doiMatch);
      keyAlias.set(titleKey, doiMatch);
    } else {
      const existingKey = (doiMatch ?? titleMatch)!;
      byKey.set(existingKey, mergePapers(byKey.get(existingKey)!, paper));
      if (doiKey) keyAlias.set(doiKey, existingKey);
      keyAlias.set(titleKey, existingKey);
    }
  }

  return Array.from(byKey.values());
}

function getDeduplicationKey(paper: UnifiedPaper): string {
  // Always generate a title key as primary dedup — DOI is supplementary
  // This fixes cases where same paper from different sources has DOI in one but not the other
  const titleKey = normalizeTitle(paper.title);
  if (titleKey.length >= 20) return `title:${titleKey}`;
  if (paper.doi) return `doi:${paper.doi.toLowerCase()}`;
  return `title:${titleKey}`;
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/<[^>]+>/g, "") // strip HTML tags like <i>
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "")
    .slice(0, 80);
}

/**
 * Canonical order-independent paper merge:
 * Always keeps the HIGHER-AUTHORITY published version's title, venue, and year
 * (e.g. Science 2026 beats an earlier arXiv/ICLR 2025 preprint carrying the same DOI!),
 * while taking the maximum citationCount, longest non-truncated abstract, and best OA links.
 */
export function mergePapers(a: UnifiedPaper, b: UnifiedPaper): UnifiedPaper {
  const tierA = getVenueAuthorityTier({
    ...a,
    venue: cleanVenueName(a.venue),
    journalMeta: a.journalMeta ?? getJournalMetadata(cleanVenueName(a.venue)),
    journalRanking: a.journalRanking ?? getJournalRanking(cleanVenueName(a.venue)),
  });
  const tierB = getVenueAuthorityTier({
    ...b,
    venue: cleanVenueName(b.venue),
    journalMeta: b.journalMeta ?? getJournalMetadata(cleanVenueName(b.venue)),
    journalRanking: b.journalRanking ?? getJournalRanking(cleanVenueName(b.venue)),
  });

  // Choose canonical base for title / venue / year:
  // 1. Higher venue authority tier (published Science/Nature/UTD24 > conference > arXiv preprint)
  // 2. Newer published year when both are non-preprints at the same tier
  // 3. Longer clean abstract as final tie-breaker
  let canonical: UnifiedPaper;
  let other: UnifiedPaper;
  if (tierA !== tierB) {
    [canonical, other] = tierA > tierB ? [a, b] : [b, a];
  } else if ((a.year ?? 0) !== (b.year ?? 0) && !isPreprintVenue(a.venue, a.doi) && !isPreprintVenue(b.venue, b.doi)) {
    [canonical, other] = (a.year ?? 0) > (b.year ?? 0) ? [a, b] : [b, a];
  } else {
    const aAbsLen = a.abstract?.length ?? 0;
    const bAbsLen = b.abstract?.length ?? 0;
    [canonical, other] = aAbsLen >= bAbsLen ? [a, b] : [b, a];
  }

  // Pick the fuller, non-truncated abstract
  const isTruncated = (s?: string) => !s || s.includes("…") || s.includes("...");
  let bestAbstract = canonical.abstract;
  if (!bestAbstract || (isTruncated(bestAbstract) && !isTruncated(other.abstract)) || ((other.abstract?.length ?? 0) > bestAbstract.length + 40 && !isTruncated(other.abstract))) {
    bestAbstract = other.abstract ?? bestAbstract;
  }

  // Prefer published non-preprint DOI over arXiv DOI
  const pickDoi = (d1?: string, d2?: string) => {
    if (d1 && !d1.toLowerCase().startsWith("10.48550/")) return d1;
    if (d2 && !d2.toLowerCase().startsWith("10.48550/")) return d2;
    return d1 ?? d2;
  };

  const merged: UnifiedPaper = {
    ...canonical,
    venue: cleanVenueName(canonical.venue) || cleanVenueName(other.venue) || canonical.venue || other.venue,
    abstract: bestAbstract,
    doi: pickDoi(canonical.doi, other.doi),
    year: canonical.year ?? other.year,
    authors: canonical.authors.length >= other.authors.length ? canonical.authors : other.authors,
    citationCount: Math.max(a.citationCount ?? 0, b.citationCount ?? 0),
    referenceCount: Math.max(a.referenceCount ?? 0, b.referenceCount ?? 0),
    openAccessPdf: canonical.openAccessPdf ?? other.openAccessPdf,
    pdfUrl: canonical.pdfUrl ?? other.pdfUrl,
    externalId: canonical.externalId ?? other.externalId,
    fieldsOfStudy: canonical.fieldsOfStudy?.length ? canonical.fieldsOfStudy : other.fieldsOfStudy,
  };

  // Preserve _tldr if present on either record
  const tldr = (canonical as unknown as Record<string, unknown>)._tldr ?? (other as unknown as Record<string, unknown>)._tldr;
  if (tldr) {
    (merged as unknown as Record<string, unknown>)._tldr = tldr;
  }

  return merged;
}
