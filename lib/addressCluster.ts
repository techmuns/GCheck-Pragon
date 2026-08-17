import type { LinkedEntity, Subject } from "./types";
import { searchWeb } from "./collectors/google";
import { entityMentioned } from "./queries";

// ── Registered-address clusters ───────────────────────────────────────────────
// Two companies filed to the same registered office are not necessarily related,
// but they are worth a look — a shared address is one of the cheap, unglamorous
// ties a promoter group leaves behind, and it is exactly the kind of link the
// client asked us to catch ("brand transfers / common addresses"). This is the
// weakest of the discovery methods and it is treated as such: it only runs on an
// address distinctive enough to search, it takes company names only from
// aggregator company pages (not arbitrary result titles), and every node it
// produces is marked as an address-cluster lead for a human to weigh — never a
// finding on its own.
//
// True co-location needs the paid registry's address index; this is the
// open-source floor under that, and the scope note says so rather than implying
// the cluster is exhaustive.

// Generic address words that identify no specific place — dropped so a search is
// built from the distinctive parts (a building name, a locality) not "road" and
// "floor".
const ADDR_STOP = new Set([
  "no", "flat", "floor", "flr", "plot", "block", "road", "rd", "street", "st", "lane", "cross",
  "phase", "sector", "opp", "opposite", "near", "behind", "above", "below", "ground", "first",
  "second", "third", "fourth", "building", "bldg", "complex", "tower", "wing", "industrial",
  "area", "estate", "village", "post", "dist", "district", "state", "india", "main", "feet",
  "foot", "gate", "chowk", "nagar", "colony", "layout", "extension", "town", "city", "west",
  "east", "north", "south", "unit", "shop", "office", "premises",
]);

/** The distinctive words of an address — pincodes, plot numbers and generic
 *  furniture removed. Pure and order-preserving. */
export function addressTokens(address: string): string[] {
  return (address || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !/^\d+$/.test(t) && !ADDR_STOP.has(t) && t.length >= 4);
}

/** A short, distinctive fragment to search on — the handful of words most likely
 *  to be the building and locality. Empty when the address has nothing
 *  distinctive, which is the signal NOT to run a cluster search (a generic
 *  fragment returns a city's worth of unrelated companies). */
export function addressFragment(address: string, max = 4): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of addressTokens(address)) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out.join(" ");
}

/** Are two registered addresses the same place? A strong token overlap, so a
 *  shared building survives different punctuation and ordering while two
 *  addresses that merely share a city do not. */
export function sameAddress(a: string, b: string): boolean {
  const ta = new Set(addressTokens(a));
  const tb = addressTokens(b);
  if (ta.size === 0 || tb.length === 0) return false;
  const overlap = tb.filter((t) => ta.has(t)).length;
  // Two distinctive tokens in common — a building and a locality, say — is a
  // real co-location signal that survives a spelling difference elsewhere
  // ("Bangalore" vs "Bengaluru"); one shared token is just a shared city.
  return overlap >= 2;
}

// Aggregator company-page URL shapes — the only results a company NAME is taken
// from, because their title reliably IS a company. An arbitrary page that
// happens to mention the address is not.
const AGG_COMPANY =
  /(zaubacorp\.com\/company\/|thecompanycheck\.com\/company\/|tofler\.in\/[^/]+\/company\/|falconebiz\.com\/[^/]*company|quickcompany\.in\/company\/)/i;

/** The company name out of an aggregator page title, with the aggregator's own
 *  suffix trimmed ("Acme Pvt Ltd - Zauba Corp" → "Acme Pvt Ltd"). */
export function companyFromAggregatorTitle(title: string): string | undefined {
  const t = (title || "")
    .split(/\s*[|–—\-]\s*(?:zauba\s*corp|the\s*company\s*check|tofler|falcon\s*ebiz|quickcompany|zaubacorp)/i)[0]
    .replace(/\s+/g, " ")
    .trim();
  return t.length >= 4 ? t : undefined;
}

const SIGNIFICANT = /[a-z]{2,}/i;

/**
 * Other companies filed to the subject's registered address.
 *
 * Thin and conservative: skips a generic address, searches the distinctive
 * fragment against the aggregators, and returns only names read off aggregator
 * company pages. Company mode only; wrapped so a failed search yields nothing.
 */
export async function discoverAddressCluster(
  subject: Subject,
  address: string | undefined,
  emit?: (text: string, meta?: { level?: "step" | "query" | "warn" }) => void,
  cap = 5,
): Promise<LinkedEntity[]> {
  if (subject.type === "director" || !address) return [];
  if ((process.env.ENABLE_ADDRESS_CLUSTER ?? "true").toLowerCase() === "false") return [];

  const fragment = addressFragment(address);
  if (fragment.split(" ").filter(Boolean).length < 2) {
    emit?.("Registered address is not distinctive enough to search for co-located companies", { level: "warn" });
    return [];
  }

  emit?.(`Looking for companies at the same registered address (${fragment})`, { level: "step" });
  const query = `"${fragment}" (zaubacorp OR "the company check" OR tofler OR "registered office" OR CIN)`;

  let results: Array<{ title: string; url?: string; snippet?: string }> = [];
  try {
    results = await searchWeb(query);
  } catch (err) {
    emit?.(`  address search failed — ${err instanceof Error ? err.message : String(err)}`, { level: "warn" });
    return [];
  }

  const out: LinkedEntity[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (out.length >= cap) break;
    if (!r.url || !AGG_COMPANY.test(r.url)) continue;
    const name = companyFromAggregatorTitle(r.title);
    if (!name || !SIGNIFICANT.test(name)) continue;
    // Never the subject itself, and only names distinctive enough to screen.
    if (entityMentioned(name, subject.company) || entityMentioned(subject.company, name)) continue;
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      kind: "company",
      linkType: "address-cluster",
      via: [`${subject.company} (same registered address)`],
      hop: 1,
      note: `Listed at the subject's registered address (${fragment}) — verify co-location before weighing.`,
      url: r.url,
    });
  }

  if (out.length > 0) emit?.(`${out.length} company(ies) share the registered address — screening them too`);
  else emit?.("No co-located companies found in open sources (a full address index needs the paid registry)");
  return out;
}
