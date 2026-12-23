/**
 * Complete journal metadata — Easyscholar-style multi-dimensional classification.
 *
 * Dimensions:
 * - ABS (Chartered ABS Academic Journal Guide 2024) — 1635 journals
 * - JCR 分区 (Journal Citation Reports Q1-Q4)
 * - SJR 分区 (Scimago Q1-Q4, derived from ABS when unavailable)
 * - 中科院分区 (一区/二区/三区/四区)
 * - SSCI / SCI 索引
 * - CSSCI 南大核心
 * - 北大核心
 * - CCF 等级 (A/B/C)
 * - ABDC 等级 (A-star, A, B, C)
 * - FMS 推荐期刊
 * - Impact Factor
 */
import { ABS_RATINGS, JOURNAL_IF } from "./journal-data";
import {
  CCF_RANKINGS,
  CSSCI_JOURNALS,
  PKU_CORE_JOURNALS,
  JCR_QUARTILES,
  ABDC_RANKINGS,
  FMS_JOURNALS,
  CAS_ZONE_3,
  CAS_ZONE_4,
  CONFERENCE_RANKINGS,
  type ConferenceInfo,
} from "./easyscholar-data";
import { SSCI_JCR, SSCI_SET, SCI_JCR_Q1Q2, SCI_SET } from "./jcr-data";

export interface JournalMetadata {
  impactFactor?: number;
  sjrQuartile?: "Q1" | "Q2" | "Q3" | "Q4";
  jcrQuartile?: "Q1" | "Q2" | "Q3" | "Q4";
  absRating?: "4*" | "4" | "3" | "2" | "1";
  abdcRating?: "A*" | "A" | "B" | "C";
  ccfRating?: "A" | "B" | "C";
  ssci: boolean;
  sci: boolean;
  cssci: boolean;
  pkuCore: boolean;
  fms: boolean;
  casZone?: "一区" | "二区" | "三区" | "四区";
  conference?: ConferenceInfo;
}

// ─── 中科院分区 一区/二区 (top-tier management journals) ────
const CAS_ZONE_1 = new Set([
  "academy of management journal", "academy of management review", "administrative science quarterly",
  "strategic management journal", "management science", "journal of finance", "journal of financial economics",
  "review of financial studies", "journal of accounting and economics", "journal of accounting research",
  "the accounting review", "journal of marketing", "journal of marketing research", "journal of consumer research",
  "mis quarterly", "information systems research", "operations research", "organization science",
  "journal of applied psychology", "american economic review", "econometrica", "quarterly journal of economics",
  "journal of political economy", "review of economic studies",
  "nature", "science", "cell", "the lancet", "new england journal of medicine",
]);

const CAS_ZONE_2 = new Set([
  "journal of management", "journal of management studies", "journal of international business studies",
  "organizational behavior and human decision processes", "journal of operations management", "marketing science",
  "journal of the academy of marketing science", "production and operations management",
  "journal of business venturing", "entrepreneurship theory and practice", "journal of business ethics",
  "contemporary accounting research", "review of accounting studies", "accounting organizations and society",
  "journal of management information systems", "journal of financial and quantitative analysis",
  "research policy", "human relations", "journal of organizational behavior", "leadership quarterly",
  "organization studies", "journal of world business", "british journal of management",
  "human resource management", "journal of business research", "journal of consumer psychology",
  "nature medicine", "nature materials", "nature nanotechnology", "nature methods",
  "advanced materials", "energy & environmental science", "chemical reviews",
]);

// ─── Normalize + Match ───────────────────────────

const JOURNAL_ABBREV_MAP: Record<string, string> = {
  "acm comput surv": "acm computing surveys",
  "proc natl acad sci": "proceedings of the national academy of sciences",
  "proc natl acad sci u s a": "proceedings of the national academy of sciences",
  "n engl j med": "new england journal of medicine",
  "nat hum behav": "nature human behaviour",
  "nat mach intell": "nature machine intelligence",
  "nat commun": "nature communications",
  "nat med": "nature medicine",
  "sci adv": "science advances",
  "j manage": "journal of management",
  "j mark": "journal of marketing",
  "j mark res": "journal of marketing research",
  "j consum res": "journal of consumer research",
  "j bus res": "journal of business research",
  "j bus ethics": "journal of business ethics",
  "acad manage j": "academy of management journal",
  "acad manage rev": "academy of management review",
  "strateg manage j": "strategic management journal",
  "manage sci": "management science",
  "mis q": "mis quarterly",
  "inf syst res": "information systems research",
  "comput hum behav": "computers in human behavior",
};

/** Full/partial conference patterns → canonical key in CONFERENCE_RANKINGS & CCF_RANKINGS */
const CONFERENCE_PATTERNS: Array<{ re: RegExp; key: string; ccf?: "A" | "B" | "C"; info?: ConferenceInfo }> = [
  { re: /\b(chi|human factors in computing systems|sigchi)\b/i, key: "chi", ccf: "A" },
  { re: /\baaai\b|\bassociation for the advancement of artificial intelligence\b/i, key: "aaai", ccf: "A" },
  { re: /\bneurips\b|\bnips\b|\bneural information processing systems\b/i, key: "neurips", ccf: "A" },
  { re: /\bicml\b|\binternational conference on machine learning\b/i, key: "icml", ccf: "A" },
  { re: /\biclr\b|\binternational conference on learning representations\b/i, key: "iclr" },
  { re: /\bijcai\b|\binternational joint conference on artificial intelligence\b/i, key: "ijcai", ccf: "A" },
  { re: /\bcvpr\b|\bcomputer vision and pattern recognition\b/i, key: "cvpr", ccf: "A" },
  { re: /\biccv\b|\binternational conference on computer vision\b/i, key: "iccv", ccf: "A" },
  { re: /\beccv\b|\beuropean conference on computer vision\b/i, key: "eccv", ccf: "B" },
  { re: /\bacl\b|\bannual meeting of the association for computational linguistics\b/i, key: "acl", ccf: "A" },
  { re: /\bemnlp\b|\bempirical methods in natural language processing\b/i, key: "emnlp", ccf: "B" },
  { re: /\bnaacl\b|\bnorth american chapter of the association for computational linguistics\b/i, key: "naacl", ccf: "B" },
  { re: /\bcoling\b|\binternational conference on computational linguistics\b/i, key: "coling", ccf: "B" },
  { re: /\bkdd\b|\bsigkdd\b|\bknowledge discovery and data mining\b/i, key: "kdd", ccf: "A" },
  { re: /\bsigir\b|\bresearch and development in information retrieval\b/i, key: "sigir", ccf: "A" },
  { re: /\bthe web conference\b|\bworld wide web\b|\bwww conference\b/i, key: "www", ccf: "A" },
  { re: /\bcscw\b|\bcomputer supported cooperative work\b/i, key: "cscw", ccf: "A" },
  { re: /\bwsdm\b|\bweb search and data mining\b/i, key: "wsdm", ccf: "B" },
  { re: /\brecsys\b|\bconference on recommender systems\b/i, key: "recsys", ccf: "B" },
  { re: /\bfacct\b|\bfairness accountability and transparency\b/i, key: "facct", info: { tier: "A", field: "AI伦理", fullName: "ACM Conference on Fairness, Accountability, and Transparency" } },
  { re: /\baies\b|\bai ethics and society\b/i, key: "aies", info: { tier: "A", field: "AI伦理", fullName: "AAAI/ACM Conference on AI, Ethics, and Society" } },
  { re: /\bicis\b|\binternational conference on information systems\b/i, key: "icis" },
  { re: /\bacademy of management\b/i, key: "aom" },
];

function normalize(name: string): string {
  const n = name
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/&/g, "and")
    .replace(/[-/]/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return JOURNAL_ABBREV_MAP[n] ?? n;
}

/** Variant keys for lookup (handles hyphenated vs spaced & trailing singular/plural 's') */
function normalizeVariants(venue: string): string[] {
  const n = normalize(venue);
  if (!n) return [];
  const variants = new Set<string>([n]);
  // Also try removing hyphens without spaces (matches keys built with old regex)
  const rawCollapsed = venue
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9\u4e00-\u9fff\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (rawCollapsed) variants.add(rawCollapsed);
  // Singular/plural on last word (e.g. "human computer interactions" ↔ "human computer interaction")
  for (const v of [...variants]) {
    if (v.endsWith("s") && v.length > 10) variants.add(v.slice(0, -1));
  }
  return [...variants];
}

function findInRecord<T>(venue: string, map: Record<string, T>): T | undefined {
  const variants = normalizeVariants(venue);
  if (variants.length === 0) return undefined;
  for (const v of variants) {
    if (map[v] !== undefined) return map[v];
  }
  const n = variants[0];
  if (n.length < 8) return undefined;
  // Substring match — strict: require 85% length similarity to avoid false positives
  // e.g. "information systems frontiers" must NOT match "information systems research"
  for (const [key, value] of Object.entries(map)) {
    if (key.length < 8) continue;
    for (const v of variants) {
      if (v.length < 8) continue;
      const shorter = Math.min(key.length, v.length);
      const longer = Math.max(key.length, v.length);
      if (shorter / longer < 0.85) continue;
      if (v === key || v.includes(key) || key.includes(v)) return value;
    }
  }
  return undefined;
}

function matchesSet(venue: string, set: Set<string>): boolean {
  const variants = normalizeVariants(venue);
  if (variants.length === 0) return false;
  for (const v of variants) {
    if (set.has(v)) return true;
  }
  const n = variants[0];
  if (n.length < 8) return false;
  for (const j of set) {
    if (j.length < 8) continue;
    for (const v of variants) {
      if (v.length < 8) continue;
      const shorter = Math.min(j.length, v.length);
      const longer = Math.max(j.length, v.length);
      if (shorter / longer < 0.85) continue;
      if (v.includes(j) || j.includes(v)) return true;
    }
  }
  return false;
}

function detectConferenceFromVenueOrDoi(
  venue: string,
  doi?: string
): { conference?: ConferenceInfo; ccf?: "A" | "B" | "C" } {
  const n = normalize(venue);
  // Check ACL Anthology DOI prefixes even when Google Scholar truncates venue to "Proceedings of the 64th …"
  if (doi && /^10\.18653\/v1\//i.test(doi)) {
    if (/acl-(?:long|short)/i.test(doi)) {
      return { conference: CONFERENCE_RANKINGS["acl"], ccf: "A" };
    }
    if (/emnlp/i.test(doi)) {
      return { conference: CONFERENCE_RANKINGS["emnlp"], ccf: "B" };
    }
    if (/naacl/i.test(doi)) {
      return { conference: CONFERENCE_RANKINGS["naacl"], ccf: "B" };
    }
  }
  // Skip AIES false-match on AAAI (check AIES before AAAI because "AAAI/ACM Conference on AI, Ethics, and Society" contains both!)
  if (/\bai ethics and society\b|\baies\b/i.test(n)) {
    return {
      conference: { tier: "A", field: "AI伦理", fullName: "AAAI/ACM Conference on AI, Ethics, and Society" },
    };
  }
  for (const p of CONFERENCE_PATTERNS) {
    if (p.re.test(n)) {
      return {
        conference: p.info ?? CONFERENCE_RANKINGS[p.key],
        ccf: p.ccf ?? CCF_RANKINGS[p.key],
      };
    }
  }
  return {};
}

// ─── Main function ───────────────────────────────

export function getJournalMetadata(
  venue: string | undefined | null,
  doi?: string
): JournalMetadata {
  if (!venue && !doi) return { ssci: false, sci: false, cssci: false, pkuCore: false, fms: false };
  const safeVenue = venue ?? "";
  const normVenue = normalize(safeVenue);

  // Detect Nature Partner Journals (npj Digital Medicine, npj Quantum Information, etc.)
  const isNpj = normVenue.startsWith("npj ") && normVenue.length > 5;

  const absRatingStr = findInRecord(safeVenue, ABS_RATINGS);
  const absRating = absRatingStr as JournalMetadata["absRating"];
  const impactFactor = findInRecord(safeVenue, JOURNAL_IF);

  // JCR quartile — authoritative: first check JCR 2024 SSCI data, then SCIE, then hand-curated
  const ssciJcrQ = findInRecord(safeVenue, SSCI_JCR as Record<string, string>) as JournalMetadata["jcrQuartile"];
  const sciJcrQ = findInRecord(safeVenue, SCI_JCR_Q1Q2 as Record<string, string>) as JournalMetadata["jcrQuartile"];
  const handJcrQ = findInRecord(safeVenue, JCR_QUARTILES);
  const jcrQuartile = ssciJcrQ ?? sciJcrQ ?? handJcrQ ?? (isNpj ? "Q1" : undefined);

  // ABDC rating
  const abdcRating = findInRecord(safeVenue, ABDC_RANKINGS);

  // Conference + CCF detection (handles full names, truncated proceedings, and ACL Anthology DOIs)
  const confDetected = detectConferenceFromVenueOrDoi(safeVenue, doi);
  const ccfRating = findInRecord(safeVenue, CCF_RANKINGS) ?? confDetected.ccf;

  // SSCI: authoritative check from JCR 2024 SSCI journal list (3523 journals)
  const ssci = !!ssciJcrQ || matchesSet(safeVenue, SSCI_SET);

  // SCI: authoritative check from JCR 2024 SCIE journal list + Nature Partner Journals
  const sci = !!sciJcrQ || matchesSet(safeVenue, SCI_SET) || isNpj;

  // CSSCI (南大核心)
  const cssci = matchesSet(safeVenue, CSSCI_JOURNALS);

  // 北大核心
  const pkuCore = matchesSet(safeVenue, PKU_CORE_JOURNALS);

  // FMS 推荐
  const fms = matchesSet(safeVenue, FMS_JOURNALS);

  // CAS zones (四级)
  let casZone: JournalMetadata["casZone"];
  if (matchesSet(safeVenue, CAS_ZONE_1) || isNpj) casZone = "一区";
  else if (matchesSet(safeVenue, CAS_ZONE_2)) casZone = "二区";
  else if (matchesSet(safeVenue, CAS_ZONE_3)) casZone = "三区";
  else if (matchesSet(safeVenue, CAS_ZONE_4)) casZone = "四区";

  // SJR quartile: only show when we have actual JCR data, don't derive from ABS
  let sjrQuartile: JournalMetadata["sjrQuartile"];
  if (impactFactor && impactFactor > 5) sjrQuartile = "Q1";
  else if (impactFactor && impactFactor > 3) sjrQuartile = "Q2";

  // Conference detection
  const conference = findInRecord(safeVenue, CONFERENCE_RANKINGS) ?? confDetected.conference;

  return {
    impactFactor, absRating, jcrQuartile, abdcRating, ccfRating,
    ssci, sci, cssci, pkuCore, fms, casZone, sjrQuartile, conference,
  };
}

// ─── OpenAlex fallback for truly unknown journals ──

// Process-level cache so repeated searches don't re-query the same journals against OpenAlex
const oaJournalCache = new Map<string, Partial<JournalMetadata>>();
let oaJournalCooldownUntil = 0;

export async function enrichVenueFromOpenAlex(
  venue: string
): Promise<Partial<JournalMetadata>> {
  const key = normalize(venue);
  if (!key) return {};
  if (oaJournalCache.has(key)) return oaJournalCache.get(key)!;
  if (Date.now() < oaJournalCooldownUntil) return {};

  try {
    const { appendOpenAlexAuth } = await import("./openalex");
    const params = new URLSearchParams({
      search: venue,
      per_page: "1",
      select: "display_name,summary_stats,h_index,is_oa",
    });
    appendOpenAlexAuth(params);
    const res = await fetch(
      `https://api.openalex.org/sources?${params}`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.status === 429) {
      oaJournalCooldownUntil = Date.now() + 10 * 60 * 1000;
      return {};
    }
    if (!res.ok) return {};
    const data = await res.json();
    const source = data.results?.[0];
    if (!source) {
      oaJournalCache.set(key, {});
      return {};
    }
    const ifVal = source.summary_stats?.["2yr_mean_citedness"];
    const result: Partial<JournalMetadata> =
      ifVal && ifVal <= 100 ? { impactFactor: Math.round(ifVal * 10) / 10 } : {};
    oaJournalCache.set(key, result);
    return result;
  } catch {
    return {};
  }
}

export async function batchEnrichJournals(
  venues: string[]
): Promise<Map<string, Partial<JournalMetadata>>> {
  const results = new Map<string, Partial<JournalMetadata>>();
  const unknowns = venues.filter((v) => !findInRecord(v, JOURNAL_IF));
  const unique = [...new Set(unknowns)];

  // Return cached entries immediately without hitting OpenAlex
  const toFetch: string[] = [];
  for (const venue of unique) {
    const key = normalize(venue);
    if (oaJournalCache.has(key)) {
      results.set(venue, oaJournalCache.get(key)!);
    } else if (toFetch.length < 5 && Date.now() >= oaJournalCooldownUntil) {
      toFetch.push(venue);
    }
  }

  if (toFetch.length > 0) {
    await Promise.all(
      toFetch.map(async (venue) => {
        const meta = await enrichVenueFromOpenAlex(venue);
        results.set(venue, meta);
      })
    );
  }
  return results;
}
