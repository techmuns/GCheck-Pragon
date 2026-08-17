import type { LinkedEntity, Subject } from "./types";
import { hasLlm, hasReader } from "./collectors/env";
import { searchWeb, sleep } from "./collectors/google";
import { readArticles } from "./collectors/reader";
import { canonicalUrl } from "./collectors/types";

// ── Brand lineage: the predecessor a company admits on its own website ────────
// The most expensive miss in the benchmarked checks was reachable through NO
// directorship at all. Ingex Botanicals was incorporated in 2020 with a clean
// board; its own "About Us" page said "Ingex Botanicals (formerly OLS),
// established in 2007" and reused the exact brand names (MaQxan, Sesavita) of
// Olive Lifesciences — a company that went through NCLT, whose founder is under
// an ED/PMLA prosecution. A registry sweep of the current directors reaches none
// of that: the tie exists only because the company itself discloses it.
//
// So this reads what the subject says about its own history and turns a
// self-disclosed lineage into a named predecessor the relationship map can then
// screen. Regex is the deterministic floor — the phrases a company uses for
// this ("formerly", "erstwhile", "part of the __ group") are stereotyped and
// worth parsing exactly and for free. A model may add to it, never replace it,
// and every model-supplied predecessor carries a verbatim quote from the page or
// it is dropped, the same rule the rest of the pipeline holds its model to.

export type LineageKind =
  | "formerly"
  | "erstwhile"
  | "previously"
  | "rebranded"
  | "demerged"
  | "group"
  | "founding-year";

export interface LineageClaim {
  kind: LineageKind;
  /** The predecessor / parent name as written, when one could be read. An
   *  abbreviation ("OLS") is kept — it is still a lead, and the resolving search
   *  expands it. Absent for a bare founding-year discrepancy. */
  predecessor?: string;
  /** A founding year the company claims for itself, for the discrepancy test. */
  year?: number;
  /** The sentence the claim was read from, verbatim — nothing is paraphrased,
   *  so a reader can confirm the company said it. */
  quote: string;
}

// Keywords that introduce a predecessor, longest/most-specific first so
// "previously known as" is not shadowed by "previously". First letters are made
// case-tolerant explicitly ("[Ff]ormerly") rather than with the /i flag: the
// name capture below relies on a case-SENSITIVE [A-Z] to know where the company
// name ends, and a global /i would let it run straight through the lowercase
// words after it ("... Limited before the rebrand").
const LINEAGE_LEADS: Array<{ kind: LineageKind; lead: string }> = [
  { kind: "formerly", lead: "[Ff]ormerly\\s+known\\s+as" },
  { kind: "formerly", lead: "[Ff]ormerly" },
  { kind: "previously", lead: "[Pp]reviously\\s+known\\s+as" },
  { kind: "previously", lead: "[Pp]reviously" },
  { kind: "previously", lead: "[Ee]arlier\\s+known\\s+as" },
  { kind: "erstwhile", lead: "[Ee]rstwhile" },
  { kind: "rebranded", lead: "[Rr]ebranded\\s+from" },
  { kind: "rebranded", lead: "[Rr]enamed\\s+from" },
  { kind: "demerged", lead: "(?:[Ss]pun\\s+off|[Cc]arved\\s+out|[Dd]emerged|[Hh]ived\\s+off)\\s+from" },
];

// A company-like name after the lead word: a run of Title-Case words, ALLCAPS
// abbreviations (OLS), ampersands and dots, stopping at the first delimiter or
// joining word. Case-sensitive [A-Z], deliberately — that is what tells the name
// from the lowercase prose that follows it. Bounded, so a greedy capture cannot
// swallow the rest of the sentence and call it a company name.
const NAME_RUN = "([A-Z][A-Za-z0-9&.'\\-]*(?:\\s+(?:[A-Z][A-Za-z0-9&.'\\-]*|&|and|of|the))*)";
const NAME_STOP = /\s+(?:group|which|that|was|is|were|are|has|had|before|in|since|established|founded|and\s+is|to\s+)/i;

/** Trim trailing legal/stop noise a greedy capture may have grabbed. */
function cleanName(raw: string): string {
  let s = raw.trim().replace(/[\s.,;:)]+$/, "").replace(/^[\s(]+/, "").trim();
  // Drop a trailing lone conjunction/preposition the run allowed mid-name.
  s = s.replace(/\s+(?:and|of|the)$/i, "").trim();
  return s;
}

/** Is this a usable predecessor name — not a bare stop-word or a single letter. */
function usablePredecessor(name: string): boolean {
  const n = name.trim();
  if (n.length < 2) return false;
  if (!/[A-Za-z]/.test(n)) return false;
  // A single lowercase word slipped through the Title-Case gate is noise.
  if (/^[a-z]/.test(n)) return false;
  const STOP = new Set(["the", "a", "an", "our", "this", "it", "we", "part", "group", "company"]);
  return !STOP.has(n.toLowerCase());
}

/**
 * Every self-disclosed lineage claim on a page of a company's own prose.
 *
 * Pure and deterministic — this is the tested core. It reads the phrases a
 * company uses to describe where it came from and, where it can, the name of
 * what it came from. It does not decide what the claim means; it surfaces it,
 * with the sentence it sits in, for the relationship map to screen and a human
 * to weigh.
 */
export function extractLineageClaims(text: string): LineageClaim[] {
  if (!text) return [];
  const out: LineageClaim[] = [];
  const seen = new Set<string>();

  const push = (claim: LineageClaim) => {
    const key = `${claim.kind}:${(claim.predecessor ?? claim.year ?? "").toString().toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(claim);
  };

  // Predecessor / rename claims. Case-sensitive so the name capture stops where
  // the Title-Case words do.
  for (const { kind, lead } of LINEAGE_LEADS) {
    const re = new RegExp(`${lead}\\s+(?:the\\s+)?${NAME_RUN}`, "g");
    for (const m of text.matchAll(re)) {
      const captured = m[1] ?? "";
      const cut = captured.search(NAME_STOP);
      const name = cleanName(cut >= 0 ? captured.slice(0, cut) : captured);
      if (!usablePredecessor(name)) continue;
      push({ kind, predecessor: name, quote: sentenceAround(text, m.index ?? 0) });
    }
  }

  // "part of the X group" / "a X group company". Case-sensitive, first letters
  // made tolerant, for the same reason the predecessor patterns are.
  for (const m of text.matchAll(
    new RegExp(`\\b(?:[Pp]art\\s+of|[Aa])\\s+(?:the\\s+)?${NAME_RUN}\\s+[Gg]roup\\b`, "g"),
  )) {
    const name = cleanName(m[1] ?? "");
    if (!usablePredecessor(name)) continue;
    push({ kind: "group", predecessor: `${name} Group`, quote: sentenceAround(text, m.index ?? 0) });
  }

  // A founding year the company claims for itself.
  const year = foundingYearClaim(text);
  if (year) {
    const idx = text.search(/\b(?:established|founded|since|incorporated)\s+(?:in\s+)?(?:19|20)\d{2}\b/i);
    push({ kind: "founding-year", year, quote: idx >= 0 ? sentenceAround(text, idx) : `Founded ${year}` });
  }

  return out;
}

/** The earliest plausible founding year a page claims — a claim of 2007 on a
 *  2020-incorporated company is a lineage signal the caller can test against the
 *  register's own incorporation date. */
export function foundingYearClaim(text: string): number | undefined {
  const years: number[] = [];
  for (const m of text.matchAll(/\b(?:established|founded|since|serving\s+since|operating\s+since)\s+(?:in\s+)?((?:19|20)\d{2})\b/gi)) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2100) years.push(y);
  }
  return years.length > 0 ? Math.min(...years) : undefined;
}

/** Distinct predecessor names across a page's lineage claims. */
export function lineagePredecessors(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of extractLineageClaims(text)) {
    if (!c.predecessor) continue;
    const key = c.predecessor.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.predecessor);
  }
  return out;
}

// ── The verbatim sentence a match sits in ────────────────────────────────────
// A quote is only evidence if it is the source's words. This returns the
// sentence around a hit — bounded, so a page with no full stops cannot return a
// paragraph — trimmed of the markdown furniture a reader would not have typed.
function sentenceAround(text: string, index: number): string {
  const start = Math.max(0, text.lastIndexOf(".", index) + 1);
  let end = text.indexOf(".", index);
  if (end === -1 || end - start > 300) end = Math.min(text.length, index + 200);
  return text
    .slice(start, end + 1)
    .replace(/[#*_>`\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

// ── Discovery: find the site, read the history, name the predecessor ──────────

const SPACING_MS = 350;
const MAX_READS = 2;

/** Aggregators and directories describe a company but are not the company
 *  speaking about itself — a self-disclosed lineage has to come from the
 *  company's own page. */
const NOT_OWN_SITE = /(zaubacorp|tofler|thecompanycheck|tracxn|justdial|indiamart|linkedin|facebook|wikipedia|indiafilings|falconebiz|quickcompany|\.gov\.)/i;

/**
 * Read the subject's own site and return any self-disclosed predecessor as a
 * scope node the relationship map can screen.
 *
 * Thin, wrapped and non-fatal: no reader, no site, or an unreadable page each
 * cost only the lineage path, never the run. Company mode only — a person has no
 * "About Us".
 */
export async function discoverLineage(
  subject: Subject,
  opts?: {
    emit?: (text: string, meta?: { url?: string; level?: "step" | "query" | "fetch" | "warn" }) => void;
    incorporatedYear?: number;
  },
): Promise<LinkedEntity[]> {
  const emit = opts?.emit;
  if (subject.type === "director") return [];
  const company = subject.company.trim();
  if (!company) return [];
  if (!hasReader()) {
    emit?.("No reader configured — the company's own history page cannot be read for lineage", { level: "warn" });
    return [];
  }

  emit?.(`Reading ${company}'s own site for a self-disclosed predecessor`);
  const queries = [
    `"${company}" about us history`,
    `"${company}" "formerly" OR "erstwhile" OR "part of"`,
    `"${company}" our story company profile`,
  ];

  const candidates = new Map<string, { url: string; score: number }>();
  for (let i = 0; i < queries.length; i++) {
    if (i > 0) await sleep(SPACING_MS);
    emit?.(`Search ${i + 1}/${queries.length} — ${queries[i]}`, { level: "query" });
    try {
      for (const r of await searchWeb(queries[i])) {
        const key = canonicalUrl(r.url);
        if (!key || !r.url || NOT_OWN_SITE.test(r.url)) continue;
        const score = siteScore(r.url, r.title, r.snippet);
        const held = candidates.get(key);
        if (!held || score > held.score) candidates.set(key, { url: r.url, score });
      }
    } catch (err) {
      emit?.(`  lineage search failed — ${err instanceof Error ? err.message : String(err)}`, { level: "warn" });
    }
  }

  const urls = [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, MAX_READS).map((c) => c.url);
  if (urls.length === 0) {
    emit?.("No company-owned history page found — lineage left unresolved");
    return [];
  }

  const task =
    `Extract every passage where ${company} describes its own origin, predecessor, former name, ` +
    `parent group, or founding year — keep phrases like "formerly", "erstwhile", "part of the ... group", ` +
    `"established in <year>" verbatim, including any older company or brand names.`;
  // The reader narrates at a slightly different level set; map its "cache" line
  // onto "fetch" so the log stays typed without losing the event.
  const readerEmit = emit
    ? (t: string, m?: { url?: string; level?: "fetch" | "warn" | "cache" }) =>
        emit(t, { url: m?.url, level: m?.level === "cache" ? "fetch" : m?.level })
    : undefined;
  const articles = await readArticles(urls, task, readerEmit);

  const found = new Map<string, LinkedEntity>();
  for (const article of articles) {
    const claims = extractLineageClaims(article.text);
    for (const c of claims) {
      if (c.kind === "founding-year") {
        // Only a signal when it contradicts the register — a company that says
        // "since 2007" but was incorporated in 2020 is standing on someone
        // else's history, and that someone is worth finding.
        if (opts?.incorporatedYear && c.year && c.year < opts.incorporatedYear - 1) {
          emit?.(
            `${company} claims to date from ${c.year} but was incorporated ${opts.incorporatedYear} — a predecessor is implied`,
            { level: "warn" },
          );
        }
        continue;
      }
      if (!c.predecessor) continue;
      const key = c.predecessor.toLowerCase();
      if (found.has(key)) continue;
      found.set(key, {
        name: c.predecessor,
        kind: "company",
        linkType: "brand-lineage",
        via: [company],
        hop: 1,
        note: c.quote,
        url: article.url,
      });
      emit?.(`Self-disclosed lineage — ${company} says "${c.quote.slice(0, 120)}"`, { url: article.url });
    }
  }

  // A model pass may add predecessors the phrase patterns missed, but only with
  // a verbatim quote that is actually on the page — the same honesty gate the
  // regex floor meets for free.
  if (hasLlm() && articles.length > 0) {
    try {
      const extra = await modelLineage(company, articles);
      for (const e of extra) {
        const key = e.name.toLowerCase();
        if (found.has(key)) continue;
        found.set(key, e);
        emit?.(`Self-disclosed lineage (read) — ${company} → ${e.name}`, { url: e.url });
      }
    } catch {
      // The regex floor already stands; a model miss costs nothing.
    }
  }

  return [...found.values()];
}

function siteScore(url: string, title: string, snippet?: string): number {
  let s = 0;
  const u = url.toLowerCase();
  if (/(about|history|story|company|who-we-are|heritage|legacy)/.test(u)) s += 3;
  if (/(formerly|erstwhile|since\s+\d{4}|part of)/i.test(`${title} ${snippet ?? ""}`)) s += 2;
  s += 1; // a non-aggregator page naming the company is worth reading
  return s;
}

// The model extractor is intentionally in this file, not profile.ts: it shares
// the honesty gate but nothing else, and keeping it here means the lineage rule
// (verbatim quote or dropped) lives beside the regex rule it backs up.
async function modelLineage(company: string, articles: Array<{ url: string; text: string; title?: string }>): Promise<LinkedEntity[]> {
  const { extractLineageWithModel } = await import("./lineageModel");
  return extractLineageWithModel(company, articles);
}
