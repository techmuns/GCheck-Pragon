import type {
  AppConfig,
  CollectorResult,
  DiligenceFinding,
  Finding,
  LinkedEntity,
  LinkType,
  PersonDiligence,
  Subject,
} from "./types";
import { collectors, type CollectorContext } from "./collectors";
import { assembleBrief } from "./assemble";
import { resolveDirector, anchorNames } from "./collectors/indiafilings";
import { compareByHierarchy, seniorRole, type RankablePerson } from "./hierarchy";
import { nameFromTitle } from "./people";
import { normaliseDin } from "./directorId";
import { cleanFindingText, titleCaseName } from "./text";
import { searchWeb } from "./collectors/google";
import { entityMentioned } from "./queries";
import { discoverFounders } from "./founders";
import { linkTypeLabel } from "./relationships";
import type { PersonDiligence as Person, RelatedEntityFinding } from "./types";

// ── Board diligence ──────────────────────────────────────────────────────────
// Running a company is not the same as running its people. The company brief
// lists the board; this puts each director through their own focused pre-screen
// and streams the verdicts back one at a time.
//
// Two principles carry over from the rest of the app, and they are the whole
// reason this can be trusted:
//
//   • Namesake safety. A director is checked by their DIN, not the spelling of
//     their name: their registry record supplies the companies that ANCHOR every
//     search, so a case naming some other Arun Misra is graded "unverified" and
//     never charged to this one. The reduction reuses assembleBrief, so it
//     inherits that grading wholesale.
//   • It can never break the run. Every person is deadlined and wrapped; a
//     person whose checks fail becomes a "couldn't complete" card, never an
//     exception that strands the company brief that already shipped.

/** Which sources each director is screened against. Kept lighter than a full
 *  director run — this fans out across a whole board — but every one of these is
 *  a real risk signal: the register (other directorships + standing), the web
 *  red-flag sweep, and litigation. Widen it with DILIGENCE_SOURCES for a deeper,
 *  slower run (e.g. add `news,profile`). */
function diligenceSources(): string[] {
  const raw = (process.env.DILIGENCE_SOURCES ?? "").trim();
  if (raw) return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return ["indiafilings", "google", "indiankanoon"];
}

function maxPeople(): number {
  const n = Number(process.env.DILIGENCE_MAX_PEOPLE);
  return Number.isFinite(n) && n > 0 ? n : 10;
}
function concurrency(): number {
  const n = Number(process.env.DILIGENCE_CONCURRENCY);
  return Number.isFinite(n) && n > 0 ? n : 3;
}
function personDeadlineMs(): number {
  const n = Number(process.env.DILIGENCE_PERSON_DEADLINE_SECONDS);
  return (Number.isFinite(n) && n > 0 ? n : 120) * 1000;
}

/** Diligence is company-only, and can be switched off entirely. */
export function diligenceEnabled(subject: Subject): boolean {
  if (subject.type === "director") return false;
  return (process.env.ENABLE_BOARD_DILIGENCE ?? "true").toLowerCase() !== "false";
}

interface Seed {
  name: string;
  din?: string;
  role?: string;
  tenure?: string;
}

function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The people to run, richest-source-first and ordered by office.
 *
 * Taken from the same registry director rows the Key People list is built from,
 * deduped on DIN (the one identifier a namesake cannot share), plus any
 * promoters the user named. Ordered by seniority so a truncated board keeps the
 * Managing Director, not the fifth independent director.
 */
export function extractBoard(collected: CollectorResult[], subject: Subject): Seed[] {
  const byKey = new Map<string, Seed & RankablePerson>();
  const add = (s: Seed) => {
    const din = normaliseDin(s.din ?? "");
    const key = din ? `din:${din}` : `name:${s.name.toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...s, din: din || s.din });
      return;
    }
    existing.din ??= din || s.din;
    existing.tenure ??= s.tenure;
    existing.role = seniorRole(existing.role, s.role);
  };

  for (const sid of ["indiafilings", "registry"]) {
    const c = collected.find((x) => x.sourceId === sid);
    if (c?.status !== "done") continue;
    for (const h of c.hits) {
      if (h.extra?.category !== "director") continue;
      const name = str(h.extra?.name) ?? nameFromTitle(h.title);
      if (!name) continue;
      add({
        name,
        din: str(h.extra?.din),
        role: str(h.extra?.designation) ?? str(h.extra?.role),
        tenure: str(h.extra?.tenure),
      });
    }
  }

  // Promoters the user named ride alongside the board.
  for (const p of subject.promoters) {
    if (p.trim()) add({ name: p.trim(), role: "Promoter" });
  }

  return [...byKey.values()].sort(compareByHierarchy);
}

/**
 * Run every director's diligence, streaming each result as it lands.
 *
 * `onUpdate` is called with the whole people array every time one changes state,
 * so the caller can publish it straight onto the run — the board fills with
 * verdicts live rather than all at once at the end.
 */
export async function runBoardDiligence(
  subject: Subject,
  collected: CollectorResult[],
  config: AppConfig,
  hooks: { emit?: (text: string) => void; onUpdate?: (people: PersonDiligence[]) => void },
): Promise<PersonDiligence[]> {
  const seeds = extractBoard(collected, subject).slice(0, maxPeople());
  if (seeds.length === 0) return [];

  const people: PersonDiligence[] = seeds.map((s) => ({
    id: s.din ? `din:${normaliseDin(s.din)}` : `name:${slug(s.name)}`,
    name: s.name,
    din: s.din ? normaliseDin(s.din) : undefined,
    role: s.role,
    tenure: s.tenure,
    status: "pending",
    concerns: [],
    otherDirectorships: [],
  }));
  const publish = () => hooks.onUpdate?.(people.map((p) => ({ ...p })));

  hooks.emit?.(`Screening ${people.length} director(s) individually`);
  publish();

  let completed = 0;
  await mapPool(seeds, concurrency(), async (seed, i) => {
    people[i].status = "running";
    publish();
    try {
      const result = await withDeadline(
        diligenceOne(seed, subject.company, config),
        `Diligence for ${seed.name}`,
        personDeadlineMs(),
      );
      people[i] = { ...people[i], ...result, status: "done" };
    } catch (err) {
      people[i] = {
        ...people[i],
        status: "error",
        note: `Could not complete this check — ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    completed += 1;
    const v = people[i].verdict;
    hooks.emit?.(
      `Director ${completed}/${people.length}: ${people[i].name}` +
        (people[i].status === "error"
          ? " — could not complete"
          : v === "red"
            ? " — RED FLAG"
            : v === "amber"
              ? ` — ${people[i].concerns.length} to review`
              : " — nothing adverse"),
    );
    publish();
  });

  return people;
}

/** Screen one director and reduce their mini-brief to a diligence card. */
async function diligenceOne(seed: Seed, companyName: string, config: AppConfig): Promise<Partial<PersonDiligence>> {
  // Settle identity first, so every search is anchored to the companies this
  // person actually sits on — that is what tells their record from a namesake's.
  let din = seed.din ? normaliseDin(seed.din) : undefined;
  let resolvedName = seed.name;
  const anchors = new Set<string>([companyName]);
  let companies: Array<{ name: string; status?: string }> | undefined;
  try {
    const record = await withDeadline(
      resolveDirector({ din, name: seed.name, anchorCompany: companyName }),
      `Registry record for ${seed.name}`,
      45000,
    );
    if (record) {
      din = record.din || din;
      resolvedName = record.name || seed.name;
      for (const a of anchorNames(record)) anchors.add(a);
      // Structured company list, for the board's relationship network. Kept
      // separate from the rendered directorship lines so the graph works on
      // names and statuses rather than parsing display strings.
      companies = record.entities.map((e) => ({ name: e.name, status: e.status }));
    }
  } catch {
    // No registry record — fall through on the name and the parent company
    // alone. assembleBrief will mark everything name-matched, so nothing is
    // charged to this person that cannot be tied to them.
  }

  const directorSubject: Subject = {
    type: "director",
    company: resolvedName,
    promoters: [],
    din,
    anchors: [...anchors],
  };

  const collected = await runSources(directorSubject, diligenceSources(), config);
  const brief = assembleBrief(directorSubject, collected, config);
  const urlByRef = new Map(brief.citations.filter((c) => c.url).map((c) => [c.ref, c.url as string]));
  // The card is already titled with this person's name and the register writes
  // in capitals, so the raw finding — "PANKAJ KUMAR VERMA: "SOME CO LIMITED" —
  // matched legal." — is mostly noise repeated once per row. Cleaned here, at
  // the source, so the screen and the exported report agree.
  const shownName = titleCaseName(resolvedName) || resolvedName;
  const link = (f: Finding): DiligenceFinding => ({
    severity: f.severity,
    text: cleanFindingText(f.text, resolvedName).split(resolvedName).join(shownName),
    url: f.sourceRef !== undefined ? urlByRef.get(f.sourceRef) : undefined,
  });

  const summary = brief.sections.find((s) => s.id === "red-flags");
  const concerns = (summary?.findings ?? [])
    .filter((f) => f.severity === "red" || f.severity === "amber")
    .slice(0, 5)
    .map(link);

  const directorships = (brief.sections.find((s) => s.id === "directorships")?.findings ?? [])
    .filter((f) => f.severity !== "clear")
    .slice(0, 8)
    .map(link);

  return {
    din,
    name: shownName,
    verdict: brief.verdict,
    headline: cleanFindingText(brief.headline, resolvedName).split(resolvedName).join(shownName),
    concerns,
    otherDirectorships: directorships,
    companies: companies?.map((c) => ({ name: titleCaseName(c.name) || c.name, status: c.status })),
    note: din ? undefined : "No unique registry record matched this name — findings are name-matched only.",
  };
}

// ── Running a subset of collectors for one subject ───────────────────────────

async function runSources(subject: Subject, sourceIds: string[], config: AppConfig): Promise<CollectorResult[]> {
  const keywords = config.keywords.filter((k) => k.enabled).map((k) => k.term);
  const results = await Promise.all(
    sourceIds.map(async (id): Promise<CollectorResult> => {
      const source = config.sources.find((s) => s.id === id);
      const collector = collectors[id];
      const name = source?.name ?? id;
      const base = { sourceId: id, sourceName: name, kind: source?.kind ?? ("api" as const) };
      if (!source || source.locked || !collector) {
        return { ...base, status: "skipped", note: "Not run in diligence mode.", hits: [] };
      }
      // Deliberately quiet — a whole board's worth of per-source chatter would
      // bury the person-level progress the log is trying to show.
      const ctx: CollectorContext = { subject, keywords };
      try {
        return await withDeadline(collector(ctx), name, personDeadlineMs());
      } catch (err) {
        return { ...base, status: "error", note: err instanceof Error ? err.message : String(err), hits: [] };
      }
    }),
  );
  return results;
}

// ── Small concurrency + deadline helpers ─────────────────────────────────────

/** Run `fn` over `items` with at most `limit` in flight, preserving index. */
async function mapPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

/** Resolve with the work, or reject once the deadline passes. */
function withDeadline<T>(work: Promise<T>, label: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not respond within ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer)) as Promise<T>;
}

// ── Second-order sweep: the companies around the board ──────────────────────
// The most serious finding in the manual governance checks we benchmarked
// against was never going to surface under the subject's own name: an ED
// arrest and a ₹1,500cr PMLA matter at a company two steps away — reached
// through a director's other ventures — with funds allegedly routed through a
// sibling entity. The subject's name appears in none of the coverage.
//
// The register already gives us the hop: each screened director carries the
// companies filed against their DIN. This sweeps the most significant of those
// entities through the red-flag search, so adverse material AT a related
// company reaches the brief THROUGH the person who connects them.

/** How many related entities one run may sweep. Each costs one search. */
function relatedSweepMax(): number {
  const n = Number(process.env.RELATED_SWEEP_MAX);
  return Number.isFinite(n) && n > 0 ? n : 6;
}

/** The red-flag terms a related entity is swept under. Narrower than the full
 *  keyword set on purpose: at one hop out, only the serious end of the
 *  vocabulary is worth a metered search. */
const RELATED_TERMS = [
  "fraud",
  '"enforcement directorate"',
  "PMLA",
  '"money laundering"',
  "insolvency",
  "NCLT",
  "scam",
  "ponzi",
];

/**
 * Which related entities earn a search, most significant first.
 *
 * Shared entities lead — a company two board members sit on binds the board to
 * whatever happens there. Entities the register flags as not in good standing
 * come next; the rest follow. The subject itself is excluded (it has the whole
 * rest of the run), and so are struck-off shells with a single link when the
 * cap is tight — exported for the checks, because this ranking IS the feature.
 */
export function rankRelatedEntities(
  people: Person[],
  subjectCompany: string,
  cap: number = relatedSweepMax(),
): Array<{ name: string; via: string[]; status?: string; linkType: LinkType }> {
  const byName = new Map<string, { name: string; via: string[]; status?: string; linkType: LinkType }>();
  for (const p of people) {
    for (const c of p.companies ?? []) {
      const name = c.name.trim();
      if (!name || entityMentioned(name, subjectCompany) || entityMentioned(subjectCompany, name)) continue;
      const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const held = byName.get(key);
      if (held) {
        if (!held.via.includes(p.name)) held.via.push(p.name);
        held.status = held.status ?? c.status;
      } else {
        byName.set(key, { name, via: [p.name], status: c.status, linkType: "directorship" });
      }
    }
  }
  const adverse = (s?: string) => Boolean(s && /strike|liquidat|dissolv|defunct|amalgamat|dormant/i.test(s));
  // A related entity sharing the subject's distinctive first word — Ingex Lab
  // beside Ingex Botanicals — is a probable sibling in the same group, and the
  // benchmark case's fund-routing allegation ran through exactly such a
  // sibling. The name test elsewhere exists to keep siblings APART when
  // attributing findings; here the same signal is a reason to look closer.
  const subjectHead = headToken(subjectCompany);
  const sibling = (name: string) => Boolean(subjectHead && headToken(name) === subjectHead);
  return [...byName.values()]
    .sort((a, b) => {
      if (b.via.length !== a.via.length) return b.via.length - a.via.length;
      const as_ = sibling(a.name) ? 1 : 0;
      const bs = sibling(b.name) ? 1 : 0;
      if (bs !== as_) return bs - as_;
      const av = adverse(a.status) ? 1 : 0;
      const bv = adverse(b.status) ? 1 : 0;
      if (bv !== av) return bv - av;
      return a.name.localeCompare(b.name);
    })
    .slice(0, cap);
}

/** The distinctive first word of a company name, for sibling detection. */
function headToken(name: string): string | undefined {
  const NOISE = new Set(["the", "shri", "sri", "new", "india", "indian", "national"]);
  const t = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !NOISE.has(w))[0];
  return t;
}

export { familyClusters } from "./family";


/** How many company nodes get the founder-identification hop, and how many
 *  founders each. Bounded because every founder is one more metered search. */
function founderExpandMax(): number {
  const n = Number(process.env.FOUNDER_EXPAND_MAX);
  return Number.isFinite(n) && n > 0 ? n : 4;
}
function foundersPerEntity(): number {
  const n = Number(process.env.FOUNDERS_PER_ENTITY);
  return Number.isFinite(n) && n > 0 ? n : 2;
}
/** The most nodes one run will screen, across every discovery method. */
function nodeCap(): number {
  const n = Number(process.env.RELATIONSHIP_NODE_CAP);
  return Number.isFinite(n) && n > 0 ? n : 12;
}

/** The serious end of the vocabulary a FOUNDER is screened on. Narrower than the
 *  entity sweep on purpose: a person's name is namesake-prone, so only the
 *  gravest terms earn the false-positive risk. */
const FOUNDER_TERMS = [
  "fraud",
  '"enforcement directorate"',
  "PMLA",
  '"money laundering"',
  "arrested",
  "chargesheet",
  "scam",
  "ponzi",
  "CBI",
];

function normKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}
function sameEntity(a: string, b: string): boolean {
  const ka = normKey(a);
  return ka.length > 0 && ka === normKey(b);
}

/**
 * Merge seeds from every discovery method onto one deduped node list.
 *
 * A company reached two ways keeps the STRONGER statement of how it is tied: a
 * self-disclosed brand lineage outranks a shared directorship to the same
 * company, because "they say they used to be this company" is a more specific
 * fact than "a director sits on both". Lineage and directorship ties lead the
 * list; the total is capped so cost stays bounded.
 */
function mergeSeeds(all: LinkedEntity[]): LinkedEntity[] {
  const order: Record<LinkType, number> = {
    "brand-lineage": 0,
    directorship: 1,
    "address-cluster": 2,
    "founder-linked": 3,
  };
  const byKey = new Map<string, LinkedEntity>();
  for (const s of all) {
    const k = normKey(s.name);
    if (!k) continue;
    const held = byKey.get(k);
    if (!held) {
      byKey.set(k, { ...s, via: [...s.via] });
      continue;
    }
    for (const v of s.via) if (!held.via.includes(v)) held.via.push(v);
    held.status ??= s.status;
    held.note ??= s.note;
    held.url ??= s.url;
    if (order[s.linkType] < order[held.linkType]) held.linkType = s.linkType;
    held.hop = Math.min(held.hop, s.hop);
  }
  return [...byKey.values()]
    .sort((a, b) => order[a.linkType] - order[b.linkType] || a.hop - b.hop || b.via.length - a.via.length)
    .slice(0, nodeCap());
}

function summariseLinks(seeds: LinkedEntity[]): string {
  const counts = new Map<LinkType, number>();
  for (const s of seeds) counts.set(s.linkType, (counts.get(s.linkType) ?? 0) + 1);
  return [...counts.entries()].map(([lt, n]) => `${n} ${linkTypeLabel(lt).toLowerCase()}`).join(", ");
}

/** Search a name against a term set; keep up to three hits that actually name
 *  it — the guard that keeps a sibling's trouble off this one. */
async function adverseHits(
  name: string,
  terms: string[],
): Promise<Array<{ title: string; url?: string; snippet?: string }>> {
  try {
    const results = await searchWeb(`"${name}" (${terms.join(" OR ")})`);
    const kept: Array<{ title: string; url?: string; snippet?: string }> = [];
    for (const r of results) {
      if (kept.length >= 3) break;
      if (!entityMentioned(`${r.title} ${r.snippet ?? ""}`, name)) continue;
      kept.push({ title: r.title, url: r.url, snippet: r.snippet });
    }
    return kept;
  } catch {
    return [];
  }
}

/**
 * Map the subject's relationships and screen every node.
 *
 * Supersedes the one-hop related sweep. The seeds are no longer only the board's
 * other directorships: brand-lineage predecessors and registered-address
 * neighbours discovered upstream are handed in, each carrying how it was found.
 * Every company node is screened for adverse material; then, for the nodes worth
 * expanding, the FOUNDER of each is identified and screened as an individual —
 * the hop that reaches a compromised founder of an otherwise-clean company,
 * exactly the finding a directorship sweep of that company cannot see.
 *
 * Bounded and wrapped throughout: any one search failing costs that node's
 * findings, never the map. Returns the adverse findings AND the full scope, so a
 * clean linked entity is still recorded as screened, not silently dropped.
 */
export async function mapRelationships(
  people: Person[],
  subject: Subject,
  opts?: { seeds?: LinkedEntity[]; emit?: (text: string) => void },
): Promise<{ related: RelatedEntityFinding[]; linked: LinkedEntity[] }> {
  const emit = opts?.emit;
  const subjectCompany = subject.company;

  const directorships: LinkedEntity[] = rankRelatedEntities(people, subjectCompany).map((r) => ({
    name: r.name,
    kind: "company",
    linkType: r.linkType,
    via: r.via,
    status: r.status,
    hop: 1,
  }));

  const seeds = mergeSeeds([...(opts?.seeds ?? []), ...directorships]);
  const linked: LinkedEntity[] = [...seeds];
  if (seeds.length === 0) return { related: [], linked };

  emit?.(`Mapping ${seeds.length} linked ${seeds.length === 1 ? "entity" : "entities"} — ${summariseLinks(seeds)}`);

  const related: RelatedEntityFinding[] = [];

  // 1. Screen each company node for adverse material.
  for (const seed of seeds) {
    if (seed.kind !== "company") continue;
    const hits = await adverseHits(seed.name, RELATED_TERMS);
    for (const r of hits) {
      related.push({
        entity: seed.name,
        via: seed.via,
        status: seed.status,
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        linkType: seed.linkType,
        kind: "company",
        hop: seed.hop,
      });
    }
    if (hits.length > 0) {
      emit?.(`${seed.name}: ${hits.length} adverse mention(s) — ${linkTypeLabel(seed.linkType)}, via ${seed.via.join(", ")}`);
    }
  }

  // 2. Founder loop: expand the nodes where a founder is the likely carrier —
  //    a self-disclosed predecessor, or any node that itself came back adverse.
  const expand = seeds
    .filter((s) => s.kind === "company")
    .filter((s) => s.linkType === "brand-lineage" || related.some((r) => sameEntity(r.entity, s.name)))
    .slice(0, founderExpandMax());

  for (const seed of expand) {
    let founders: string[] = [];
    try {
      founders = await discoverFounders(seed.name, emit ? (t) => emit(t) : undefined, foundersPerEntity());
    } catch {
      founders = [];
    }
    for (const person of founders) {
      if (sameEntity(person, subjectCompany) || entityMentioned(subjectCompany, person)) continue;
      if (!linked.some((l) => sameEntity(l.name, person))) {
        linked.push({ name: person, kind: "person", linkType: "founder-linked", via: [seed.name], hop: seed.hop + 1 });
      }
      const hits = await adverseHits(person, FOUNDER_TERMS);
      let kept = 0;
      for (const r of hits) {
        if (!entityMentioned(`${r.title} ${r.snippet ?? ""}`, person)) continue;
        related.push({
          entity: person,
          via: [seed.name],
          title: r.title,
          url: r.url,
          snippet: r.snippet,
          linkType: "founder-linked",
          kind: "person",
          hop: seed.hop + 1,
        });
        kept += 1;
      }
      if (kept > 0) emit?.(`${person} — founder of ${seed.name}: ${kept} adverse mention(s)`);
    }
  }

  return { related, linked };
}
