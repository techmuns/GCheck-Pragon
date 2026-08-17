import type { LinkedEntity, LinkType, RelatedEntityFinding, Run, Severity } from "./types";
import { entityMentioned } from "./queries";

// Kept local rather than imported from verdict.ts: verdict.ts folds this
// module's exposure into the headline, so importing back the other way would
// close a cycle. The ranking is three lines and stable.
const SEV_RANK: Record<Severity, number> = { red: 3, amber: 2, clear: 1, info: 0 };
const worstOf = (a: Severity, b: Severity): Severity => (SEV_RANK[a] >= SEV_RANK[b] ? a : b);

// ── The relationship map: who is tied to the subject, how, and what is there ──
// A governance check's sharpest findings live one and two hops from the subject,
// reached by ties the subject's own name never carries: a company it used to be
// (brand lineage), a company at its address, the founder of a company its board
// touches. The discovery modules (lineage, founders, the board sweep) each find
// nodes; this is where they are graded and rolled up into one picture.
//
// Two rules, both taken straight from the manual checks this was built against:
//
//   • The LINK TYPE is stated on every row. "A related entity" throws away the
//     one fact that tells a reader how hard to look; "formerly this company, per
//     its own website" does not.
//   • Indirect exposure is graded DOWN, not up. A director who is personally
//     clean but sits on a red-flagged company is Orange, not Red — the exposure
//     is real and worth naming, but it is not their own finding. Overclaiming it
//     is the "officer is not a party" error in a different coat.

export const LINK_TYPE_LABEL: Record<LinkType, string> = {
  directorship: "Common directorship",
  "brand-lineage": "Brand lineage (self-disclosed)",
  "address-cluster": "Registered-address cluster",
  "founder-linked": "Founder of a linked entity",
};

export function linkTypeLabel(linkType: LinkType | undefined): string {
  return linkType ? LINK_TYPE_LABEL[linkType] : "Common directorship";
}

// A strong tie is one the subject cannot disown: a company it discloses it used
// to be, or one its current board sits on. These can carry a red finding all the
// way to the overall rating. A weak tie — a shared address, a founder who left
// years ago — is a lead worth screening, but on its own it is weighed by a human
// before it moves the headline, so a red at the far end of one caps at Orange.
const STRONG_LINKS: ReadonlySet<LinkType> = new Set<LinkType>(["brand-lineage", "directorship"]);

// ── Severity of adverse material, by what the text actually alleges ───────────
// The related sweep only searches serious terms, so a hit is red or amber, never
// green. The split mirrors the skill's Red/Orange criteria: criminal and
// enforcement matters are Red; insolvency, regulatory and civil matters are
// Orange.
const RED_TERMS =
  /\b(?:enforcement directorate|\bED\b|PMLA|money launder(?:ing)?|\bCBI\b|\bEOW\b|\bSFIO\b|fraud|ponzi|pyramid scheme|money circulation|arrest(?:ed)?|charge ?sheet|\bFIR\b|wilful default|willful default|disqualif|debarred|scam|siphon|embezzl|convict(?:ed|ion)?|prosecut)/;
const AMBER_TERMS =
  /\b(?:NCLT|NCLAT|insolvency|\bIBC\b|winding up|strike[- ]off|struck[- ]off|liquidat|show[- ]cause|penalt|adjudicat|dispute|recovery suit|petition|default|investigat|probe|raid|summon|notice)/;

/** Grade one piece of adverse text. Case-sensitive on the agency abbreviations
 *  so "ED" the Directorate is caught without "ed" the word forms firing. */
export function adverseSeverity(text: string): Severity {
  if (!text) return "clear";
  if (RED_TERMS.test(text)) return "red";
  if (AMBER_TERMS.test(text)) return "amber";
  // The sweep matched something serious even if this classifier does not
  // recognise the exact term — treat as amber rather than silently clear.
  return "amber";
}

const ADVERSE_STATUS = /strike|struck|liquidat|dissolv|defunct|amalgamat|dormant/i;

// ── One row of the relationship map ──────────────────────────────────────────

export interface ScopeRow {
  name: string;
  kind: "company" | "person";
  linkType: LinkType;
  /** The path from the subject — who/what connects it. */
  via: string[];
  hop: number;
  status?: string;
  /** A verbatim note on why it is in scope (a lineage phrase, say). */
  note?: string;
  /** The worst severity attaching to this node. */
  flag: Severity;
  /** Whether the flag is the node's OWN adverse material ("direct") or is
   *  inherited from a flagged node it links to ("indirect"). */
  exposure: "direct" | "indirect";
  /** Tied strongly enough that a red here can move the overall rating. */
  material: boolean;
  /** The adverse findings that attach to this node. */
  findings: RelatedEntityFinding[];
}

function key(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The subject's relationship map: every in-scope node, graded.
 *
 * Merges the discovered scope (`run.linked`) with the adverse findings
 * (`run.related`) so a clean linked entity still appears — as cleared — rather
 * than a reader being unable to tell "screened, nothing found" from "never
 * looked at". Pure: it reads the run and computes, storing nothing, the same way
 * the risk score and the network view do.
 */
export function buildScopeMap(run: Run): ScopeRow[] {
  const related = run.related ?? [];
  const nodes = new Map<string, LinkedEntity>();

  // Seed from the recorded scope.
  for (const l of run.linked ?? []) {
    const k = key(l.name);
    if (!k) continue;
    const held = nodes.get(k);
    if (!held) nodes.set(k, { ...l, via: [...l.via] });
    else {
      for (const v of l.via) if (!held.via.includes(v)) held.via.push(v);
      held.status ??= l.status;
      held.note ??= l.note;
      held.url ??= l.url;
    }
  }
  // Back-compat: a run recorded before `linked` existed still has `related`.
  // Synthesise a node for any adverse entity not already represented.
  for (const r of related) {
    const k = key(r.entity);
    if (!k || nodes.has(k)) continue;
    nodes.set(k, {
      name: r.entity,
      kind: r.kind ?? "company",
      linkType: r.linkType ?? "directorship",
      via: [...r.via],
      hop: r.hop ?? 1,
      status: r.status,
    });
  }

  // Which nodes are strongly tied — a strong link, or a node whose path runs
  // through one. Iterated to a fixpoint so a founder of a brand-lineage company
  // inherits the strong tie its parent carries.
  const strong = new Set<string>();
  for (const n of nodes.values()) if (STRONG_LINKS.has(n.linkType)) strong.add(key(n.name));
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of nodes.values()) {
      if (strong.has(key(n.name))) continue;
      if (n.via.some((v) => strong.has(key(v)))) {
        strong.add(key(n.name));
        changed = true;
      }
    }
  }

  const rows: ScopeRow[] = [];
  for (const n of nodes.values()) {
    const findings = related.filter((r) => key(r.entity) === key(n.name));
    let flag: Severity = "clear";
    let exposure: "direct" | "indirect" = "direct";

    if (findings.length > 0) {
      for (const f of findings) flag = worstOf(flag, adverseSeverity(`${f.title} ${f.snippet ?? ""}`));
    } else if (n.status && ADVERSE_STATUS.test(n.status)) {
      // A struck-off / not-in-good-standing company is an amber fact on its own.
      flag = "amber";
    }

    rows.push({
      name: n.name,
      kind: n.kind,
      linkType: n.linkType,
      via: n.via,
      hop: n.hop,
      status: n.status,
      note: n.note,
      flag,
      exposure,
      material: strong.has(key(n.name)),
      findings,
    });
  }

  // A person who links two flagged nodes but carries nothing themselves is
  // Orange by indirect exposure — the tie is real, the finding is not theirs.
  for (const row of rows) {
    if (row.flag !== "clear") continue;
    const touchesFlagged = rows.some(
      (o) => o !== row && o.flag === "red" && (o.via.some((v) => key(v) === key(row.name)) || row.via.some((v) => key(v) === key(o.name))),
    );
    if (touchesFlagged) {
      row.flag = "amber";
      row.exposure = "indirect";
    }
  }

  // Most serious first, then closest, then by name.
  return rows.sort((a, b) => SEV_RANK[b.flag] - SEV_RANK[a.flag] || a.hop - b.hop || a.name.localeCompare(b.name));
}

// ── Overall exposure the relationship map adds to the run ─────────────────────

export interface Exposure {
  /** The worst flag the map contributes to the SUBJECT's rating. A red at a
   *  strongly-tied node is red; a red reachable only through a weak tie is
   *  capped at amber, because it needs weighing before it moves the headline. */
  flag: Severity;
  /** The node that set it, for the one-line rationale. */
  via?: ScopeRow;
  /** True when the flag is inherited rather than the subject's own — the report
   *  says so, so the reader knows the finding is at a related party. */
  indirect: boolean;
}

/**
 * What the relationship map contributes to the subject's overall rating.
 *
 * Never raises the subject to red on a weak tie alone; a red there caps at
 * amber. A strong, self-disclosed or current-directorship tie to a red-flagged
 * entity does carry — that is the whole point of finding it — but it is reported
 * as an exposure at a related party, not as the subject's own criminal finding.
 */
export function overallExposure(run: Run): Exposure {
  const rows = buildScopeMap(run);
  let flag: Severity = "clear";
  let via: ScopeRow | undefined;
  for (const row of rows) {
    if (row.flag === "clear") continue;
    const contributed: Severity = row.flag === "red" && !row.material ? "amber" : row.flag;
    const next = worstOf(flag, contributed);
    if (next !== flag) {
      flag = next;
      via = row;
    }
  }
  return { flag, via, indirect: Boolean(via) };
}

/** Whether this text names the entity — re-exported so the sweep and the tests
 *  grade a hit against the node the same way. */
export function namesEntity(text: string, entity: string): boolean {
  return entityMentioned(text, entity);
}
