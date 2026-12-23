/**
 * Shared academic venue authority & composite relevance ranking utilities.
 *
 * Pure TypeScript (zero Node/DOM imports) so backend (`smart-search.ts`, `aggregator.ts`)
 * and frontend (`types.ts`) apply the exact same authoritative ranking and canonical merge rules.
 */

export interface RankablePaper {
  title?: string;
  abstract?: string;
  venue?: string;
  year?: number;
  doi?: string;
  citationCount?: number;
  relevanceScore?: number;
  rawMetadata?: Record<string, unknown>;
  journalRanking?: {
    utd24?: boolean;
    ft50?: boolean;
    abs4star?: boolean;
    badges?: string[];
  };
  journalMeta?: {
    absRating?: string;
    jcrQuartile?: string;
    sjrQuartile?: string;
    casZone?: string;
    ccfRating?: string;
    abdcRating?: string;
    ssci?: boolean;
    sci?: boolean;
    cssci?: boolean;
    pkuCore?: boolean;
    fms?: boolean;
    conference?: { tier?: string };
  };
}

const PREPRINT_PATTERNS = [
  "arxiv",
  "biorxiv",
  "medrxiv",
  "ssrn",
  "social science research network",
  "research square",
  "preprints.org",
  "osf preprints",
  "osf.io",
  "psyarxiv",
  "chemrxiv",
  "techrxiv",
  "eartharxiv",
  "socarxiv",
  "preprint",
];

const CROWN_FLAGSHIP_EXACT = new Set([
  "nature",
  "science",
  "cell",
  "the lancet",
  "lancet",
  "new england journal of medicine",
  "the new england journal of medicine",
  "n engl j med",
  "nejm",
]);

const FLAGSHIP_SUBJOURNAL_PREFIXES = [
  "nature human behav",
  "nature machine intel",
  "nature commun",
  "nature medicine",
  "nature neurosci",
  "nature climate",
  "nature energy",
  "nature sustain",
  "nature comput",
  "nature biomedical",
  "nature electronics",
  "nature food",
  "nature methods",
  "nature reviews",
  "nature biotechnology",
  "nature genetics",
  "nature physics",
  "nature chemistry",
  "nature materials",
  "nature nanotechnology",
  "nature immunology",
  "nature photonics",
  "nature ecology",
  "nature mental health",
  "science advances",
  "science robotics",
  "science translational medicine",
  "science immunology",
  "science signaling",
  "proceedings of the national academy of sciences",
  "proc natl acad sci",
  "pnas",
];

/** Clean journal venue string (strip PubMed trailing city qualifiers like "(New York, N.Y.)") */
export function cleanVenueName(venue: string | undefined | null): string {
  if (!venue) return "";
  return venue
    .replace(/\s*\([^)]*(?:new york|london|england|cambridge|mass\.|n\.y\.|u\.s\.a\.|washington|oxford|basel|tokyo)[^)]*\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isPreprintVenue(venue: string | undefined | null, doi?: string): boolean {
  const v = (venue ?? "").toLowerCase().trim();
  if (v && PREPRINT_PATTERNS.some((p) => v.includes(p))) return true;
  if (doi && /^(10\.48550\/arxiv|10\.1101\/|10\.2139\/ssrn|10\.21203\/rs\.3\.rs)/i.test(doi)) {
    return true;
  }
  return false;
}

const NON_RESEARCH_PUB_TYPES = new Set([
  "letter",
  "comment",
  "editorial",
  "news",
  "published erratum",
  "erratum",
  "retraction of publication",
  "retracted publication",
  "book review",
  "interview",
  "biography",
]);

/**
 * Detect non-research items: Letters, Comments, Responses, Editorials, News briefs, Podcasts, Errata.
 * These should NOT receive Crown Flagship (+22) boosts or outrank full research articles.
 */
export function isNonResearchItem(paper: RankablePaper): boolean {
  const v = (paper.venue ?? "").toLowerCase();
  if (v.includes("podcast") || v.includes("news")) return true;
  // Nature News / Careers / Editorial DOIs use the `10.1038/d41586-...` prefix
  if (paper.doi && /^10\.1038\/d41586-/i.test(paper.doi)) return true;

  // Check PubMed / Semantic Scholar publicationTypes & CrossRef type metadata
  const pubTypes = paper.rawMetadata?.publicationTypes;
  if (Array.isArray(pubTypes)) {
    const normalizedTypes = pubTypes.map((t) => String(t).toLowerCase().trim());
    if (normalizedTypes.some((t) => NON_RESEARCH_PUB_TYPES.has(t))) {
      return true;
    }
  }
  const crType = typeof paper.rawMetadata?.crossrefType === "string"
    ? paper.rawMetadata.crossrefType.toLowerCase().trim()
    : "";
  if (crType && (crType === "book-review" || crType === "erratum" || crType === "editorial" || crType === "letter")) {
    return true;
  }

  // Title patterns for reader letters, responses, errata, book reviews
  const t = (paper.title ?? "").trim();
  if (
    /[-—–:]\s*response\.?$/i.test(t) ||
    /^(response to|reply to|comment on|erratum|corrigendum|correction to|book review)\b/i.test(t)
  ) {
    return true;
  }

  // In Crown Flagships (Science / Nature / Cell / Lancet / NEJM), full Research Articles & Reviews
  // always carry abstracts; 0-abstract items with <= 5 citations are Letters / Perspectives / News blurbs
  const cleanedVenue = cleanVenueName(paper.venue).toLowerCase();
  if (
    cleanedVenue &&
    CROWN_FLAGSHIP_EXACT.has(cleanedVenue) &&
    (!paper.abstract || paper.abstract.trim().length < 40) &&
    (paper.citationCount ?? 0) <= 5
  ) {
    return true;
  }

  return false;
}

/** Backwards-compatible alias */
export const isNewsOrPodcast = isNonResearchItem;

/**
 * Journal / venue authority tier (higher = more authoritative published venue):
 *   5 = Crown Flagships (Science, Nature, Cell, The Lancet, NEJM — full research articles & reviews only)
 *   4 = Flagship sub-journals (Nature Human Behaviour, npj Digital Medicine, Science Advances, PNAS) + UTD24 / FT50 / ABS 4* / ABS 4
 *   3 = Top Q1 / ABS 3 / 中科院一区 / CCF A / ABDC A* / Top会议
 *   2 = Other peer-reviewed journals & conferences (SSCI, SCI, CSSCI, Q2+, named non-preprint venues)
 *   1 = Preprints (arXiv, bioRxiv, SSRN, etc.) or unknown/empty venue
 */
export function getVenueAuthorityTier(paper: RankablePaper): 1 | 2 | 3 | 4 | 5 {
  const cleaned = cleanVenueName(paper.venue).toLowerCase();
  const meta = paper.journalMeta;
  const ranking = paper.journalRanking;

  if (isPreprintVenue(cleaned, paper.doi)) return 1;
  if (isNonResearchItem(paper)) return 2;

  // Tier 5: Exact Crown Flagship journals (full research articles/reviews)
  if (cleaned && CROWN_FLAGSHIP_EXACT.has(cleaned)) {
    return 5;
  }

  // Tier 4: Nature/Science research sub-journals (including npj *), PNAS, UTD24, FT50, ABS 4* / 4
  if (
    cleaned &&
    (cleaned.startsWith("npj ") ||
      FLAGSHIP_SUBJOURNAL_PREFIXES.some(
        (prefix) =>
          cleaned === prefix ||
          cleaned.startsWith(prefix + " ") ||
          cleaned.startsWith(prefix + ":")
      ))
  ) {
    return 4;
  }
  if (
    ranking?.utd24 ||
    ranking?.ft50 ||
    ranking?.abs4star ||
    meta?.absRating === "4*" ||
    meta?.absRating === "4"
  ) {
    return 4;
  }

  // Tier 3: Top-tier Q1 / ABS 3 / CAS Zone 1 / CCF A / ABDC A* / Top conference
  if (
    meta?.absRating === "3" ||
    meta?.jcrQuartile === "Q1" ||
    meta?.casZone === "一区" ||
    meta?.ccfRating === "A" ||
    meta?.abdcRating === "A*" ||
    meta?.conference?.tier === "Top"
  ) {
    return 3;
  }

  // Tier 2: Any other peer-reviewed journal or conference
  if (
    meta?.ssci ||
    meta?.sci ||
    meta?.cssci ||
    meta?.pkuCore ||
    meta?.fms ||
    meta?.jcrQuartile ||
    meta?.absRating ||
    meta?.conference ||
    cleaned.length > 0
  ) {
    return 2;
  }

  return 1;
}

const AUTHORITY_BONUS: Record<1 | 2 | 3 | 4 | 5, number> = {
  5: 22,
  4: 16,
  3: 10,
  2: 5,
  1: 0,
};

function getRelevanceBand(score: number | undefined): number {
  if (score == null) return 3;
  if (score >= 8) return 0; // Core on-topic
  if (score >= 6) return 1; // Moderately related
  return 2;                 // Low relevance / off-topic
}

/**
 * Composite academic rank score within a relevance band.
 * Combines AI topical relevance, peer-reviewed venue authority, and age-normalized citation impact.
 * Off-topic papers (band >= 2) receive NO venue authority boost so irrelevant top-journal hits never float up.
 */
export function computeRelevanceRankScore(
  paper: RankablePaper,
  currentYear: number = new Date().getFullYear()
): number {
  const score = paper.relevanceScore ?? 0;
  const cites = Math.max(0, paper.citationCount ?? 0);
  const band = getRelevanceBand(paper.relevanceScore);

  if (band >= 2) {
    return score * 10 + Math.min(5, Math.log10(1 + cites));
  }

  const tier = getVenueAuthorityTier(paper);
  const authorityBonus = AUTHORITY_BONUS[tier];

  // Age-normalized citation velocity + total citations (log-scaled, capped at 12)
  const year = paper.year && paper.year >= 1900 && paper.year <= currentYear + 1 ? paper.year : currentYear - 3;
  const ageYears = Math.max(0.5, currentYear - year + 0.5);
  const citesPerYear = cites / ageYears;
  const citationBonus = Math.min(
    12,
    Math.log10(1 + cites) * 3.0 + Math.log10(1 + citesPerYear) * 1.5
  );

  return score * 10 + authorityBonus + citationBonus;
}

/**
 * Unified comparator for default "relevance" sorting on both backend and frontend.
 */
export function comparePapersByRelevance(
  a: RankablePaper,
  b: RankablePaper,
  currentYear: number = new Date().getFullYear()
): number {
  const bandA = getRelevanceBand(a.relevanceScore);
  const bandB = getRelevanceBand(b.relevanceScore);
  if (bandA !== bandB) return bandA - bandB;

  if (bandA < 3) {
    const rankA = computeRelevanceRankScore(a, currentYear);
    const rankB = computeRelevanceRankScore(b, currentYear);
    if (Math.abs(rankB - rankA) > 0.01) return rankB - rankA;
  } else {
    // Both unscored: fall back to authority tier, then citations
    const tierA = getVenueAuthorityTier(a);
    const tierB = getVenueAuthorityTier(b);
    if (tierB !== tierA) return tierB - tierA;
  }

  const citesDiff = (b.citationCount ?? 0) - (a.citationCount ?? 0);
  if (citesDiff !== 0) return citesDiff;

  const yearDiff = (b.year ?? 0) - (a.year ?? 0);
  if (yearDiff !== 0) return yearDiff;

  return (a.title ?? "").localeCompare(b.title ?? "");
}
