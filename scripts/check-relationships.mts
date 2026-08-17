// ── Relationship-mapping checks ─────────────────────────────────────────────
// The discovery methods that reach a finding the subject's own name never
// carries: a self-disclosed predecessor (brand lineage), the founder of a linked
// entity, a company at the same address — and the grading that turns those nodes
// into Red / Orange / Green without overclaiming an indirect tie. Pinned against
// the Ingex case the manual skill was built on.
//
//   npm run check:relationships

import assert from "node:assert/strict";

process.env.MUNSHOT_TOKEN = "test-token";

const { extractLineageClaims, lineagePredecessors, foundingYearClaim } = await import("../lib/lineage");
const { foundersFrom } = await import("../lib/founders");
const { addressFragment, sameAddress, companyFromAggregatorTitle } = await import("../lib/addressCluster");
const { buildScopeMap, overallExposure, adverseSeverity, linkTypeLabel } = await import("../lib/relationships");
import type { Run } from "../lib/types";

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ═══ Brand lineage — the predecessor found with no shared director ═══
console.log("\nBrand lineage: the company's own site names its predecessor");

check("'(formerly OLS)' surfaces the predecessor and the founding year", () => {
  const claims = extractLineageClaims("Ingex Botanicals (formerly OLS), established in 2007, a botanical extracts maker.");
  const formerly = claims.find((c) => c.kind === "formerly");
  assert.ok(formerly, "no 'formerly' claim read");
  assert.equal(formerly!.predecessor, "OLS");
  assert.ok(formerly!.quote.toLowerCase().includes("formerly"), "the quote must be the page's own words");
  assert.equal(claims.find((c) => c.kind === "founding-year")?.year, 2007);
});

check("a full former name is read whole, not truncated", () => {
  const names = lineagePredecessors("The business was formerly known as Olive Lifesciences Private Limited before the rebrand.");
  assert.ok(names.includes("Olive Lifesciences Private Limited"), `read: ${JSON.stringify(names)}`);
});

check("'part of the X group' is captured as a parent tie", () => {
  const claims = extractLineageClaims("Acme Foods is part of the Reliance group of companies.");
  assert.ok(
    claims.some((c) => c.kind === "group" && /reliance/i.test(c.predecessor ?? "")),
    `read: ${JSON.stringify(claims)}`,
  );
});

check("a claimed founding year long before incorporation is legible", () => {
  // The signal is the discrepancy; the caller compares against the register.
  assert.equal(foundingYearClaim("Serving customers since 1998."), 1998);
});

check("ordinary marketing prose yields no lineage", () => {
  assert.deepEqual(extractLineageClaims("We are a leading manufacturer of premium paints and coatings."), []);
});

// ═══ Founder loop — the compromised founder of a clean company ═══
console.log("\nFounders: the person a linked entity answers to");

check("'founded by C.A. Anzar' is read, initials intact", () => {
  assert.deepEqual(foundersFrom("IndusViva was founded by C.A. Anzar in 2014."), ["C.A. Anzar"]);
});

check("'X, founder of Y' — the name before the word — is read", () => {
  const found = foundersFrom("C.A. Anzar, founder of Olive Lifesciences, exited in 2019.");
  assert.ok(found.includes("C.A. Anzar"), `read: ${JSON.stringify(found)}`);
});

check("a bare 'established in 2010' is not mistaken for a founder", () => {
  assert.deepEqual(foundersFrom("The company was established in 2010 and is profitable."), []);
});

check("an all-caps shout is not read as a person", () => {
  assert.deepEqual(foundersFrom("FOUNDED BY THE TEAM"), []);
});

// ═══ Registered-address cluster ═══
console.log("\nAddress cluster: the distinctive fragment and the co-location test");

check("a distinctive fragment drops pincode and furniture", () => {
  const frag = addressFragment("No. 508, Medini, 60 Feet Road, F Block, Sahakaranagar, Bangalore 560092");
  assert.ok(/medini/.test(frag) && /sahakaranagar/.test(frag), `fragment: "${frag}"`);
  assert.ok(!/560092/.test(frag) && !/\bblock\b/.test(frag), `fragment kept furniture: "${frag}"`);
});

check("a shared building reads as the same address; a shared city does not", () => {
  const a = "No. 508, Medini, Sahakaranagar, Bangalore 560092";
  assert.equal(sameAddress(a, "Medini building, Sahakaranagar, Bengaluru"), true);
  assert.equal(sameAddress(a, "Prestige Tower, Koramangala, Bangalore"), false);
});

check("a company name is lifted cleanly off an aggregator title", () => {
  assert.equal(companyFromAggregatorTitle("Olive Lifesciences Private Limited - Zauba Corp"), "Olive Lifesciences Private Limited");
});

// ═══ Grading — Red / Orange / Green without overclaiming ═══
console.log("\nGrading: severity, link type, and indirect exposure");

check("criminal/enforcement language is Red; insolvency is Orange", () => {
  assert.equal(adverseSeverity("ED arrests promoter in PMLA money laundering probe"), "red");
  assert.equal(adverseSeverity("NCLT admits insolvency petition against the company"), "amber");
});

check("the link type reads in plain words on every row", () => {
  assert.equal(linkTypeLabel("brand-lineage"), "Brand lineage (self-disclosed)");
  assert.equal(linkTypeLabel("founder-linked"), "Founder of a linked entity");
  assert.equal(linkTypeLabel(undefined), "Common directorship");
});

// The whole Ingex chain, graded: a self-disclosed lineage to a company under
// NCLT, whose founder is under an ED matter — with the subject's own board clean.
const ingexRun = {
  subject: { type: "company", company: "Ingex Botanicals", promoters: [] },
  progress: [],
  linked: [
    { name: "Olive Lifesciences Pvt Ltd", kind: "company", linkType: "brand-lineage", via: ["Ingex Botanicals"], hop: 1 },
    { name: "C.A. Anzar", kind: "person", linkType: "founder-linked", via: ["Olive Lifesciences Pvt Ltd"], hop: 2 },
    { name: "Joseph Molath", kind: "person", linkType: "directorship", via: ["Ingex Botanicals"], hop: 1 },
  ],
  related: [
    {
      entity: "Olive Lifesciences Pvt Ltd",
      via: ["Ingex Botanicals"],
      linkType: "brand-lineage",
      kind: "company",
      hop: 1,
      title: "NCLT admits insolvency resolution against Olive Lifesciences",
    },
    {
      entity: "C.A. Anzar",
      via: ["Olive Lifesciences Pvt Ltd"],
      linkType: "founder-linked",
      kind: "person",
      hop: 2,
      title: "ED arrests Olive Lifesciences founder C.A. Anzar in PMLA money laundering case",
    },
  ],
} as unknown as Run;

check("the map grades the lineage node Orange (NCLT) and the founder Red (ED)", () => {
  const rows = buildScopeMap(ingexRun);
  const olive = rows.find((r) => /olive/i.test(r.name));
  const anzar = rows.find((r) => /anzar/i.test(r.name));
  assert.equal(olive?.flag, "amber", "NCLT is an Orange fact");
  assert.equal(anzar?.flag, "red", "an ED/PMLA arrest is Red");
  assert.equal(olive?.linkType, "brand-lineage");
  assert.equal(anzar?.linkType, "founder-linked");
});

check("a strong (self-disclosed) tie to the Red founder carries to the overall", () => {
  // Anzar is founder-linked (a weak link on its own) BUT hangs off Olive, which
  // is tied to the subject by self-disclosed brand lineage — a strong path — so
  // the red propagates rather than being capped at amber.
  const exposure = overallExposure(ingexRun);
  assert.equal(exposure.flag, "red", "the Ingex chain must reach Red overall");
  assert.ok(exposure.indirect, "and it must be reported as an exposure at a related party");
});

check("a Red reached only by a weak tie caps at Orange", () => {
  const weak = {
    subject: { type: "company", company: "Subject Ltd", promoters: [] },
    progress: [],
    linked: [{ name: "Neighbour Co", kind: "company", linkType: "address-cluster", via: ["Subject Ltd (same registered address)"], hop: 1 }],
    related: [
      {
        entity: "Neighbour Co",
        via: ["Subject Ltd (same registered address)"],
        linkType: "address-cluster",
        kind: "company",
        hop: 1,
        title: "CBI books Neighbour Co in fraud case",
      },
    ],
  } as unknown as Run;
  const rows = buildScopeMap(weak);
  assert.equal(rows.find((r) => /neighbour/i.test(r.name))?.flag, "red", "the neighbour's own row is Red");
  assert.equal(overallExposure(weak).flag, "amber", "but a shared address alone caps the subject at Orange");
});

if (failures > 0) {
  console.error(`\n${failures} relationship check(s) failed.\n`);
  process.exit(1);
}
console.log("\nAll relationship-mapping checks passed.\n");
