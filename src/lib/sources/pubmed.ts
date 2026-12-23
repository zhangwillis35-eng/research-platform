/**
 * PubMed E-utilities API — biomedical literature search.
 *
 * Free, no key needed for <3 req/s. Optional NCBI_API_KEY for 10 req/s.
 * Flow: esearch (get PMIDs) → efetch (get full metadata as XML).
 */
import type { UnifiedPaper, SearchOptions, SearchResult } from "./types";
import { proxyFetch } from "@/lib/ai/proxy-fetch";
import { getEnv } from "@/lib/env";
import { cleanVenueName } from "@/lib/research/paper-ranking";

const ESEARCH_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi";
const EFETCH_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi";

// NCBI E-utilities allows 3 req/s without NCBI_API_KEY (10 req/s with key).
// Serialize calls cleanly so parallel searchPubMed + searchPubMedTopJournals never trigger HTTP 429.
let pubmedQueueTail: Promise<void> = Promise.resolve();
let pubmedLastCallAt = 0;

async function acquirePubMedSlot(hasApiKey: boolean): Promise<void> {
  const minIntervalMs = hasApiKey ? 120 : 380;
  const prev = pubmedQueueTail;
  let release!: () => void;
  pubmedQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  const waitMs = Math.max(0, minIntervalMs - (Date.now() - pubmedLastCallAt));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  pubmedLastCallAt = Date.now();
  release();
}

async function fetchPubMedWithThrottle(url: string, hasApiKey: boolean, timeoutMs: number): Promise<Response> {
  await acquirePubMedSlot(hasApiKey);
  const res = await proxyFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 429) {
    await new Promise((r) => setTimeout(r, 700));
    await acquirePubMedSlot(hasApiKey);
    return proxyFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  }
  return res;
}

const PUBMED_TOP_JOURNAL_FILTER = [
  '"Science"[ta]',
  '"Nature"[ta]',
  '"Cell"[ta]',
  '"Lancet"[ta]',
  '"N Engl J Med"[ta]',
  '"Proc Natl Acad Sci U S A"[ta]',
  '"Nat Hum Behav"[ta]',
  '"Nat Mach Intell"[ta]',
  '"Nat Commun"[ta]',
  '"Nat Med"[ta]',
  '"Sci Adv"[ta]',
  '"Sci Robot"[ta]',
].join(" OR ");

/**
 * Targeted PubMed search scoped to flagship multidisciplinary journals (Science, Nature,
 * Nature Human Behaviour, Nature Machine Intelligence, PNAS, Science Advances, Cell, Lancet, NEJM).
 * Free, unlimited, ~300ms — guarantees top-journal recall even when OpenAlex is rate-limited.
 */
export async function searchPubMedTopJournals(
  terms: string[],
  options?: { limit?: number; yearFrom?: number; yearTo?: number }
): Promise<SearchResult> {
  const cleanTerms = [...new Set(
    terms
      .map((t) => t.replace(/[()"]/g, "").trim())
      .filter((t) => t.length >= 2)
  )].slice(0, 4);
  if (cleanTerms.length === 0) return { papers: [], total: 0, source: "openalex" };

  const topicExpr = cleanTerms.map((t) => (t.includes(" ") ? `"${t}"` : t)).join(" OR ");
  const query = `(${topicExpr}) AND (${PUBMED_TOP_JOURNAL_FILTER})`;
  return searchPubMed({
    query,
    limit: options?.limit ?? 15,
    yearFrom: options?.yearFrom,
    yearTo: options?.yearTo,
  });
}

export async function searchPubMed(
  options: SearchOptions
): Promise<SearchResult> {
  const { query, limit = 20, yearFrom, yearTo } = options;
  const safeLimit = Math.min(limit, 50);

  try {
    // Step 1: esearch to get PMIDs
    const searchParams = new URLSearchParams({
      db: "pubmed",
      term: query,
      retmax: String(safeLimit),
      retmode: "json",
      sort: "relevance",
      tool: "scholarflow",
      email: "scholarflow@research.app",
    });

    if (yearFrom) searchParams.set("mindate", `${yearFrom}/01/01`);
    if (yearTo) searchParams.set("maxdate", `${yearTo}/12/31`);
    if (yearFrom || yearTo) searchParams.set("datetype", "pdat");

    const apiKey = getEnv("NCBI_API_KEY");
    if (apiKey) searchParams.set("api_key", apiKey);

    console.log(`[pubmed] Searching: ${query.slice(0, 80)}...`);

    const searchRes = await fetchPubMedWithThrottle(`${ESEARCH_BASE}?${searchParams}`, !!apiKey, 5000);

    if (!searchRes.ok) {
      console.error(`[pubmed] esearch error: ${searchRes.status}`);
      return { papers: [], total: 0, source: "openalex" };
    }

    const searchData = await searchRes.json();
    const pmids: string[] = searchData.esearchresult?.idlist ?? [];
    const total = parseInt(searchData.esearchresult?.count ?? "0", 10);

    if (pmids.length === 0) {
      console.log("[pubmed] No results found");
      return { papers: [], total: 0, source: "openalex" };
    }

    // Step 2: efetch to get full metadata
    const fetchParams = new URLSearchParams({
      db: "pubmed",
      id: pmids.join(","),
      rettype: "xml",
      retmode: "xml",
      tool: "scholarflow",
      email: "scholarflow@research.app",
    });
    if (apiKey) fetchParams.set("api_key", apiKey);

    const fetchRes = await fetchPubMedWithThrottle(`${EFETCH_BASE}?${fetchParams}`, !!apiKey, 6000);

    if (!fetchRes.ok) {
      console.error(`[pubmed] efetch error: ${fetchRes.status}`);
      return { papers: [], total: 0, source: "openalex" };
    }

    const xml = await fetchRes.text();
    const papers = parsePubMedXml(xml);

    console.log(`[pubmed] Found ${papers.length} papers`);

    return { papers, total, source: "openalex" };
  } catch (err) {
    console.error("[pubmed] search failed:", (err as Error).message);
    return { papers: [], total: 0, source: "openalex" };
  }
}

function parsePubMedXml(xml: string): UnifiedPaper[] {
  const papers: UnifiedPaper[] = [];

  const articleRegex = /<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/g;
  let match;

  while ((match = articleRegex.exec(xml)) !== null) {
    const article = match[1];

    const title = extractTag(article, "ArticleTitle")
      ?.replace(/<[^>]+>/g, "")
      .trim()
      .replace(/\.$/, "");
    if (!title) continue;

    // Join ALL <AbstractText> blocks (PubMed structured abstracts have multiple sections)
    const abstractParts: string[] = [];
    const absRegex = /<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/gi;
    let absMatch;
    while ((absMatch = absRegex.exec(article)) !== null) {
      const cleaned = absMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (cleaned) abstractParts.push(cleaned);
    }
    const abstract = abstractParts.length > 0 ? abstractParts.join(" ") : undefined;

    // Year
    const pubDateBlock = extractTag(article, "PubDate");
    const yearStr = pubDateBlock ? extractTag(pubDateBlock, "Year") : undefined;
    const year = yearStr ? parseInt(yearStr, 10) : undefined;

    // Journal — strip PubMed city qualifiers like "Science (New York, N.Y.)" → "Science"
    const journalBlock = extractTag(article, "Journal");
    const rawVenue = journalBlock ? extractTag(journalBlock, "Title") : undefined;
    const venue = rawVenue ? cleanVenueName(rawVenue) : undefined;

    // Authors
    const authors: { name: string }[] = [];
    const authorRegex = /<Author[^>]*>([\s\S]*?)<\/Author>/g;
    let authorMatch;
    while ((authorMatch = authorRegex.exec(article)) !== null) {
      const authorXml = authorMatch[1];
      const lastName = extractTag(authorXml, "LastName");
      const foreName = extractTag(authorXml, "ForeName");
      if (lastName) {
        authors.push({ name: foreName ? `${foreName} ${lastName}` : lastName });
      }
    }

    // IDs: DOI, PMID, PMCID — strip <ReferenceList> first so cited references' ArticleIds
    // NEVER overwrite this article's own DOI/PMID/PMCID!
    const articleWithoutRefs = article.replace(/<ReferenceList>[\s\S]*?<\/ReferenceList>/gi, "");
    let doi: string | undefined;
    let pmid: string | undefined;
    let pmcId: string | undefined;

    const idRegex = /<ArticleId\s+IdType="([^"]+)">([^<]+)<\/ArticleId>/g;
    let idMatch;
    while ((idMatch = idRegex.exec(articleWithoutRefs)) !== null) {
      const idType = idMatch[1];
      const idValue = idMatch[2].trim();
      if (idType === "doi" && !doi) doi = idValue;
      else if (idType === "pubmed" && !pmid) pmid = idValue;
      else if (idType === "pmc" && !pmcId) pmcId = idValue;
    }

    // If no PMID from ArticleId, try PMID tag
    if (!pmid) {
      const pmidTag = articleWithoutRefs.match(/<PMID[^>]*>(\d+)<\/PMID>/);
      if (pmidTag) pmid = pmidTag[1];
    }

    // Open access PDF link
    const openAccessPdf = pmcId
      ? `https://www.ncbi.nlm.nih.gov/pmc/articles/${pmcId}/`
      : undefined;

    // Publication types (e.g. Journal Article, Review, Letter, Comment, Editorial, News)
    const publicationTypes: string[] = [];
    const ptRegex = /<PublicationType[^>]*>([^<]+)<\/PublicationType>/gi;
    let ptMatch;
    while ((ptMatch = ptRegex.exec(article)) !== null) {
      const pt = ptMatch[1].trim();
      if (pt) publicationTypes.push(pt);
    }

    papers.push({
      title,
      abstract,
      authors,
      year: year && year > 1800 && year <= new Date().getFullYear() + 1 ? year : undefined,
      venue,
      citationCount: 0,
      referenceCount: 0,
      doi,
      externalId: pmid,
      source: "openalex",
      pdfUrl: openAccessPdf,
      openAccessPdf,
      rawMetadata: publicationTypes.length > 0 ? { publicationTypes } : undefined,
    });
  }

  return papers;
}

function extractTag(xml: string, tag: string): string | undefined {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = xml.match(regex);
  return match?.[1];
}
