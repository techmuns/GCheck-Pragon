import { searchWeb, sleep } from "./collectors/google";

// ── Founders: the person a linked entity answers to, on or off the board ──────
// The board a registry files is the CURRENT board. The person who FOUNDED a
// company is frequently not on it — they resigned, were removed, or exited at a
// resolution — and that absence is exactly the signal, not a reason to stop
// looking. Olive Lifesciences' current directors are clean; its founder, C.A.
// Anzar, is under an ED/PMLA prosecution over a ~₹1,500cr scheme at another of
// his ventures. A directorship sweep of Olive never reaches him, because he is
// no longer a director of Olive. So a linked entity is not cleared by clearing
// its board — its founder is screened as an individual in their own right.
//
// The extraction is a pure, tested function over text; discovery wraps it around
// a bounded search. A founder is a lead, never a finding: naming who founded a
// company is not an accusation, and the adverse screen on that person is what
// decides whether anything is actually there.

// A person-name run: Title-Case words, allowing initials ("C.A. Anzar",
// "K. V. Kamath"). Bounded to four tokens so a capture cannot run into the rest
// of a sentence.
const PERSON = "([A-Z][A-Za-z.]+(?:\\s+[A-Z][A-Za-z.]*){1,3})";

// Lead phrases where the founder's name FOLLOWS.
const AFTER: RegExp[] = [
  new RegExp(`(?:founded|co-?founded|promoted|established|started)\\s+by\\s+${PERSON}`, "g"),
  new RegExp(`(?:founder|co-?founder|promoter)s?\\s*(?:&\\s*\\w+\\s*)?(?:is|was|are|were|:|-)\\s*${PERSON}`, "gi"),
  new RegExp(`(?:founder|co-?founder|founder\\s*&\\s*chairman|founder\\s*and\\s*(?:ceo|chairman|md))\\s+${PERSON}`, "gi"),
];

// Lead phrases where the founder's name PRECEDES ("C.A. Anzar, founder of ...").
const BEFORE: RegExp[] = [
  new RegExp(`${PERSON}\\s*,?\\s+(?:the\\s+)?(?:founder|co-?founder|promoter)\\b`, "g"),
];

const NAME_STOP = new Set([
  "the", "a", "an", "and", "of", "in", "at", "by", "is", "was", "were", "are", "has", "had",
  "founder", "cofounder", "promoter", "chairman", "director", "company", "limited", "group",
  "he", "she", "they", "who", "which", "it", "its", "this", "that", "mr", "ms", "mrs", "dr",
]);

/** Is a captured run a plausible person name — at least two real tokens, none of
 *  them a stop-word masquerading as a surname. */
function usablePerson(name: string): boolean {
  const tokens = name.trim().split(/\s+/).filter(Boolean);
  const real = tokens.filter((t) => t.replace(/\./g, "").length > 0 && !NAME_STOP.has(t.replace(/\./g, "").toLowerCase()));
  if (real.length < 2) return false;
  // Reject an all-caps shout ("FOUNDED BY") that slipped the Title-Case gate.
  if (tokens.every((t) => t === t.toUpperCase() && t.replace(/\./g, "").length > 2)) return false;
  return true;
}

function clean(raw: string): string {
  return raw.trim().replace(/[\s.,;:]+$/, "").replace(/\s+/g, " ").trim();
}

/**
 * Every founder/promoter named in a piece of text.
 *
 * Pure and deterministic — the tested core. Reads the person the prose credits
 * with founding or promoting the company. Distinct, order-preserving.
 */
export function foundersFrom(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const name = clean(raw ?? "");
    if (!usablePerson(name)) return;
    const key = name.toLowerCase().replace(/\./g, "");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(name);
  };

  for (const re of AFTER) for (const m of text.matchAll(re)) add(m[1]);
  for (const re of BEFORE) for (const m of text.matchAll(re)) add(m[1]);
  return out;
}

// ── Discovery: search for who founded a linked entity ─────────────────────────

const SPACING_MS = 300;

/**
 * Who founded this entity, read from search results.
 *
 * Deliberately snippet-level: "X, founder of Y" lives in the result title and
 * snippet, so this costs a search or two and no page read. Bounded and wrapped —
 * a search that fails returns nothing and the caller moves on. The names it
 * returns are leads to be screened, not findings.
 */
export async function discoverFounders(
  entity: string,
  emit?: (text: string, meta?: { level?: "step" | "query" | "warn" }) => void,
  cap = 3,
): Promise<string[]> {
  const name = entity.trim();
  if (!name) return [];
  const queries = [`"${name}" founder`, `"${name}" "founded by"`];

  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < queries.length; i++) {
    if (found.length >= cap) break;
    if (i > 0) await sleep(SPACING_MS);
    emit?.(`Identifying the founder of ${name}`, { level: "query" });
    try {
      const results = await searchWeb(queries[i]);
      for (const r of results.slice(0, 6)) {
        for (const person of foundersFrom(`${r.title} ${r.snippet ?? ""}`)) {
          const key = person.toLowerCase().replace(/\./g, "");
          if (seen.has(key)) continue;
          seen.add(key);
          found.push(person);
          if (found.length >= cap) break;
        }
        if (found.length >= cap) break;
      }
    } catch (err) {
      emit?.(`  founder search failed — ${err instanceof Error ? err.message : String(err)}`, { level: "warn" });
    }
  }

  if (found.length > 0) emit?.(`${name} — founder(s): ${found.join(", ")}`);
  return found;
}
