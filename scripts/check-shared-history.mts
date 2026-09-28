// ── The shared history, against the ways it can lose or corrupt a record ─────
// Every run anyone makes is recorded on the server and read by everyone, so the
// failures that matter are the quiet ones: a finished run relabelled "running"
// by a start write that landed late, a deleted run walking back in when its
// ending arrives, a browser's upload overwriting what the server recorded, a
// colleague's migrated history duplicating runs the server already holds, a
// saved brief that re-opens without the relationship map it was written with.
//
// Runs against the file store always. Runs against Postgres too when
// HISTORY_TEST_DATABASE_URL names a database it may wipe — never DATABASE_URL,
// which is somebody's real record:
//
//   HISTORY_TEST_DATABASE_URL=postgres://localhost/paragon_test npm run check:shared-history
//
// No network beyond that database, no credential, no browser.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mockRun } from "../app/print-preview/mocks";
import { createRun, getRun, updateRun } from "../lib/store";
import {
  fileHistory,
  findRun,
  historyHealth,
  importBodies,
  importRows,
  postgresHistory,
  recordRunEnded,
  recordRunStarted,
  repairInterrupted,
  useHistoryBackend,
  validId,
  type HistoryBackend,
} from "../lib/historyServer";
import { byteLength, type ArchiveEntry } from "../lib/archive";
import type { Run } from "../lib/types";

let failures = 0;

function ok(label: string, cond: unknown, detail?: unknown): void {
  if (cond) {
    console.log(`    ✓ ${label}`);
  } else {
    failures += 1;
    console.log(`    ✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
}

/** A run in the live store, as the POST handler would leave it, finished the
 *  way the workflow finishes it. */
function liveRun(fixture: Run, status: "complete" | "error" = "complete"): Run {
  const run = createRun(fixture.subject, fixture.progress);
  const rest: Partial<Run> = { ...fixture };
  delete rest.id;
  delete rest.createdAt;
  return updateRun(run.id, {
    ...rest,
    status,
    error: status === "error" ? "Failed to assemble the brief." : undefined,
    events: [{ at: new Date(Date.parse(run.createdAt) + 90_000).toISOString(), level: "step", text: "Done" }],
  })!;
}

function localRow(id: string, over: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return {
    id,
    showInRecent: true,
    rawQuery: "Acme Industries",
    type: "company",
    company: "Acme Industries",
    promoters: [],
    startedAt: "2026-08-18T12:36:00.000Z",
    outcome: "complete",
    verdict: "amber",
    red: 0,
    amber: 2,
    sourcesDone: 9,
    sourcesTotal: 11,
    hasBody: true,
    bytes: 1234,
    ...over,
  };
}

async function suite(name: string, b: HistoryBackend): Promise<void> {
  console.log(`\n→ ${name}\n`);
  useHistoryBackend(b);

  // ── A run, start to finish ────────────────────────────────────────────────
  console.log("  a run recorded by the server, start to finish");
  const fixture = mockRun("max");
  const parent = liveRun(mockRun("short"));
  await recordRunStarted(parent, { rawQuery: "Parent Co", showInRecent: true, by: "Asha" });
  await recordRunEnded(parent.id);

  const run = createRun(fixture.subject, fixture.progress);
  const v0 = await b.version();
  await recordRunStarted(run, { rawQuery: "Max Co raw", parentId: parent.id, showInRecent: false, by: "Nitish" });
  let row = (await b.list(50)).entries.find((e) => e.id === run.id);
  ok("a row exists the moment the run starts", row?.outcome === "running", row?.outcome);
  ok("it carries who ran it", row?.by === "Nitish", row?.by);
  ok("it carries the raw query, parent and recent-list flag", row?.rawQuery === "Max Co raw" && row?.parentId === parent.id && row?.showInRecent === false);
  ok("the version moves when a row is written", (await b.version()) !== v0);

  const rest: Partial<Run> = { ...fixture };
  delete rest.id;
  delete rest.createdAt;
  updateRun(run.id, {
    ...rest,
    status: "complete",
    related: [{ name: "Sibling Pvt Ltd", via: "a shared director" } as never],
    leads: ["Who owns the sibling entity?"],
    keywordsScreened: ["fraud", "probe"],
    events: [{ at: new Date(Date.parse(run.createdAt) + 125_000).toISOString(), level: "step", text: "Done" }],
  });
  const vBefore = await b.version();
  await recordRunEnded(run.id);
  row = (await b.list(50)).entries.find((e) => e.id === run.id);
  ok("the finish is recorded with its verdict", row?.outcome === "complete" && row?.verdict === getRun(run.id)?.brief?.verdict, row);
  ok("the row says a saved copy exists", row?.hasBody === true && (row?.bytes ?? 0) > 0);
  ok("the duration is the run's own, not the clock's", row?.durationMs === 125_000, row?.durationMs);
  ok("who ran it survives the finish", row?.by === "Nitish");
  ok("the version moves when a run finishes", (await b.version()) !== vBefore);

  const saved = await b.getRecord(run.id);
  ok("the saved copy keeps the relationship map", saved?.run.related?.length === 1);
  ok("…the open leads and the keywords screened", saved?.run.leads?.length === 1 && saved?.run.keywordsScreened?.length === 2);
  const liveHits = (getRun(run.id)?.collected ?? []).reduce((n, c) => n + c.hits.length, 0);
  const savedHits = (saved?.run.collected ?? []).reduce((n, c) => n + c.hits.length, 0);
  ok("…and every hit the sources returned, untrimmed", liveHits === savedHits, { liveHits, savedHits });
  ok("…but not the activity log", (saved?.run as Run | undefined)?.events === undefined);

  // A start write that lost the race to the finish must not relabel it.
  await b.insertIfAbsent({ ...row!, outcome: "running", verdict: undefined });
  row = (await b.getEntry(run.id)) ?? undefined;
  ok("a late start write cannot relabel a finished run", row?.outcome === "complete", row?.outcome);

  // ── Reading a run back ────────────────────────────────────────────────────
  console.log("  reading a run back");
  const found = await findRun(run.id);
  ok("a run still in memory is answered live", found?.live === true);
  const ghost = { ...row!, id: "run_ghost_1", serverId: "run_ghost_1" };
  await b.save(ghost, { ...saved!.run, id: "run_ghost_1" });
  const fromStore = await findRun("run_ghost_1");
  ok("a run the process no longer holds is answered from the shared history", fromStore?.live === false && Boolean(fromStore?.run.brief));
  ok("…with an empty activity log rather than none", Array.isArray(fromStore?.run.events) && fromStore?.run.events?.length === 0);
  ok("an unknown run is still a miss", (await findRun("run_nobody_1")) === null);
  ok("a path is not an id", !validId("../../etc/passwd") && (await findRun("../x")) === null);

  // ── Failures and deletions ────────────────────────────────────────────────
  console.log("  failures and deletions");
  const failed = liveRun(mockRun("short"), "error");
  await recordRunStarted(failed, { rawQuery: "Failing Co", showInRecent: true });
  await recordRunEnded(failed.id);
  const failedRow = await b.getEntry(failed.id);
  ok("a failed run says so, with the reason", failedRow?.outcome === "error" && failedRow?.error === "Failed to assemble the brief.", failedRow);

  const doomed = createRun(fixture.subject, fixture.progress);
  await recordRunStarted(doomed, { rawQuery: "Doomed Co", showInRecent: true });
  ok("a row can be deleted", await b.remove(doomed.id));
  updateRun(doomed.id, { ...rest, status: "complete" });
  await recordRunEnded(doomed.id);
  ok("a run deleted while it ran does not come back when it lands", (await b.getEntry(doomed.id)) === null);

  // ── A start the store never saw ───────────────────────────────────────────
  console.log("  a start write that never landed");
  const orphan = liveRun(mockRun("director"));
  // Straight to the end, as if the start write had been lost to a blip.
  await recordRunEnded(orphan.id);
  const orphanRow = await b.getEntry(orphan.id);
  ok("the finish still writes a whole row", orphanRow?.outcome === "complete" && orphanRow?.serverId === orphan.id, orphanRow);

  // ── Browsers carrying their old history across ────────────────────────────
  console.log("  a browser uploading its old history");
  const res = await importRows(
    [
      localRow("lz1-aaaa"),
      // The same run the server already recorded, under the browser's own key.
      localRow("lz2-bbbb", { serverId: run.id }),
      // A browser's "running" is a run it stopped watching.
      localRow("lz3-cccc", { outcome: "running", verdict: undefined }),
      localRow("lz4-dddd", { by: "Priya" }),
      localRow("../escape"),
    ],
    "Rahul",
  );
  ok("new rows are added", res.added.includes("lz1-aaaa") && res.added.includes("lz3-cccc"), res);
  ok("a run the server already holds is not duplicated", res.present.includes("lz2-bbbb") && !res.added.includes("lz2-bbbb"), res);
  ok("a malformed id is refused outright", ![...res.added, ...res.present, ...res.deleted].includes("../escape"));
  const up1 = await b.getEntry("lz1-aaaa");
  ok("an uploaded row is attributed to the uploader when it names nobody", up1?.by === "Rahul", up1?.by);
  ok("…and keeps the name it already had", (await b.getEntry("lz4-dddd"))?.by === "Priya");
  ok("an uploaded row claims no saved copy until one arrives", up1?.hasBody === false);
  ok("a browser's 'running' becomes 'we don't know'", (await b.getEntry("lz3-cccc"))?.outcome === "unknown");

  const again = await importRows([localRow("lz1-aaaa", { verdict: "red" })], "Rahul");
  ok("uploading twice changes nothing", again.present.includes("lz1-aaaa") && (await b.getEntry("lz1-aaaa"))?.verdict === "amber");

  const body = { ...saved!.run, id: "run_old_1" };
  ok("a saved copy attaches to a row that has none", (await importBodies([{ entry: { id: "lz1-aaaa" }, run: body }])) === 1);
  ok("…and never replaces one already there", (await importBodies([{ entry: { id: "lz1-aaaa" }, run: body }])) === 0);
  ok("…nor attaches to a row that does not exist", (await importBodies([{ entry: { id: "lz9-none" }, run: body }])) === 0);
  ok("a copy without a brief is refused", (await importBodies([{ entry: { id: "lz4-dddd" }, run: { id: "x" } }])) === 0);
  ok("the row now says its copy exists", (await b.getEntry("lz1-aaaa"))?.hasBody === true);
  ok("the uploaded copy opens by the run id it was saved under", Boolean((await findRun("run_old_1"))?.run.brief));

  await b.remove("lz4-dddd");
  const back = await importRows([localRow("lz4-dddd")]);
  ok("a row someone deleted is not uploaded back", back.deleted.includes("lz4-dddd") && (await b.getEntry("lz4-dddd")) === null, back);
  await b.remove(run.id);
  const twin = await importRows([localRow("lz5-eeee", { serverId: run.id })]);
  ok("…nor is the same run under another browser's key", twin.deleted.includes("lz5-eeee"), twin);

  // ── A restart in the middle of a run ──────────────────────────────────────
  console.log("  runs a restart interrupted");
  const before = createRun(fixture.subject, fixture.progress);
  await b.insertIfAbsent({
    ...localRow("run_dead_1", { outcome: "running", verdict: undefined, serverId: "run_dead_1" }),
    startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  await recordRunStarted(before, { rawQuery: "Still Going", showInRecent: true });
  const realUptime = process.uptime;
  try {
    process.uptime = () => 10;
    await repairInterrupted();
    ok("nothing is settled while an old instance may still be finishing", (await b.getEntry("run_dead_1"))?.outcome === "running");
    useHistoryBackend(b); // resets the repair throttle
    process.uptime = () => 3600;
    await repairInterrupted();
  } finally {
    process.uptime = realUptime;
  }
  const dead = await b.getEntry("run_dead_1");
  ok("a running row no process holds is settled as interrupted", dead?.outcome === "error" && /restarted/.test(dead?.error ?? ""), dead);
  ok("a run this process is still working on is left alone", (await b.getEntry(before.id))?.outcome === "running");

  // ── Listing ───────────────────────────────────────────────────────────────
  console.log("  listing");
  const listing = await b.list(3);
  ok("the list is capped but the total is the whole record", listing.entries.length === 3 && listing.total > 3, {
    shown: listing.entries.length,
    total: listing.total,
  });
  const all = (await b.list(500)).entries;
  ok(
    "newest first",
    all.every((e, i) => i === 0 || Date.parse(all[i - 1].startedAt) >= Date.parse(e.startedAt)),
  );
  ok("the version holds still when nothing changes", (await b.version()) === (await b.version()));
  ok("the store reports itself healthy", historyHealth().ok, historyHealth());
  console.log(`    · ${all.length} rows, ${(byteLength(all) / 1024).toFixed(1)} KB listed`);
}

const dir = mkdtempSync(path.join(tmpdir(), "paragon-history-"));
try {
  const files = fileHistory(dir);
  await suite("File store", files);

  console.log("  a restart, for the file store");
  const reopened = fileHistory(dir);
  const listed = (await reopened.list(500)).entries;
  ok("a fresh process reads back every row", listed.length > 0 && listed.length === (await files.list(500)).entries.length);
  ok("…and the saved copies", Boolean(listed.find((e) => e.hasBody) && (await reopened.getRecord(listed.find((e) => e.hasBody)!.id))));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const pgUrl = process.env.HISTORY_TEST_DATABASE_URL;
if (pgUrl) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: pgUrl });
  await admin.connect();
  await admin.query("drop table if exists paragon_history; drop table if exists paragon_history_deleted;");
  await admin.end();
  const store = postgresHistory(pgUrl);
  await suite("Postgres store", store);
  // Close the pool so the process can exit.
  const pool = await (store as unknown as { db(): Promise<import("pg").Pool> }).db();
  await pool.end();
} else {
  console.log("\n→ Postgres store — skipped (set HISTORY_TEST_DATABASE_URL to a database this may wipe)");
}

console.log(failures === 0 ? "\n✓ shared history holds\n" : `\n✗ ${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
