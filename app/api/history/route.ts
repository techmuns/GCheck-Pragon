import { NextRequest, NextResponse } from "next/server";
import {
  IMPORT_MAX_ROWS,
  historyBackend,
  importBodies,
  importRows,
  repairInterrupted,
  tracked,
} from "@/lib/historyServer";
import type { ArchiveEntry } from "@/lib/archive";

export const dynamic = "force-dynamic";

const LIST_DEFAULT = 500;
const LIST_MAX = 2000;
/** An import batch past this is refused before it is parsed. */
const IMPORT_MAX_BYTES = 16 * 1024 * 1024;

// GET /api/history — the shared record, newest first.
//
// `?v=` is the version the caller already holds. When nothing has changed the
// answer is that and nothing else, so every open dashboard can poll without
// re-downloading the list each time.
export async function GET(req: NextRequest) {
  const b = historyBackend();
  const store = { backend: b.kind, durable: b.durable };
  try {
    await repairInterrupted();
    const have = req.nextUrl.searchParams.get("v");
    if (have) {
      const version = await tracked("read the history version", (x) => x.version());
      if (version === have) return NextResponse.json({ unchanged: true, version, store });
    }
    const asked = Number(req.nextUrl.searchParams.get("limit"));
    const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), LIST_MAX) : LIST_DEFAULT;
    const listing = await tracked("list the history", (x) => x.list(limit));
    return NextResponse.json({ ...listing, store });
  } catch (err) {
    return NextResponse.json(
      {
        error: `The shared history could not be read — ${err instanceof Error ? err.message : String(err)}`,
        store,
      },
      { status: 503 },
    );
  }
}

// POST /api/history — add runs to the shared record.
//
// Used by a browser carrying its old, device-only history across, and by the
// Import button. Two kinds of batch: `entries` (the rows) and `runs` (the saved
// copies, attached to rows that have none). Adds only — nothing already in the
// record is overwritten, and nothing someone deleted comes back.
export async function POST(req: NextRequest) {
  const size = Number(req.headers.get("content-length") ?? 0);
  if (size > IMPORT_MAX_BYTES) {
    return NextResponse.json({ error: "That batch is too large — send it in smaller parts." }, { status: 413 });
  }
  const body = (await req.json().catch(() => null)) as {
    entries?: unknown;
    runs?: unknown;
    by?: unknown;
  } | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Expected a JSON body." }, { status: 400 });
  }
  const entries = Array.isArray(body.entries) ? (body.entries as ArchiveEntry[]) : [];
  const runs = Array.isArray(body.runs) ? body.runs : [];
  if (entries.length > IMPORT_MAX_ROWS || runs.length > IMPORT_MAX_ROWS) {
    return NextResponse.json({ error: `At most ${IMPORT_MAX_ROWS} per batch.` }, { status: 413 });
  }
  const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 120) : undefined;

  try {
    const rows = entries.length > 0 ? await importRows(entries, by) : { added: [], present: [], deleted: [] };
    const briefs = runs.length > 0 ? await importBodies(runs) : 0;
    const b = historyBackend();
    return NextResponse.json({ ...rows, briefs, store: { backend: b.kind, durable: b.durable } });
  } catch (err) {
    return NextResponse.json(
      { error: `The shared history could not be updated — ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}
