import { historyBackend, tracked } from "@/lib/historyServer";
import { ARCHIVE_VERSION } from "@/lib/archive";

export const dynamic = "force-dynamic";

/** Everything, in practice — the list endpoint's own ceiling. */
const EXPORT_MAX_ROWS = 5000;

// GET /api/history/export — the whole shared record as one file, saved runs
// included, in the same shape the Import button reads.
//
// Streamed one saved run at a time. The record can run to hundreds of briefs,
// and building the whole file in memory on a small instance is how an export
// takes down every run in flight with it.
export async function GET() {
  let listing;
  try {
    listing = await tracked("list the history for export", (b) => b.list(EXPORT_MAX_ROWS));
  } catch (err) {
    return Response.json(
      { error: `The shared history could not be read — ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }

  const b = historyBackend();
  const withBody = listing.entries.filter((e) => e.hasBody);
  const enc = new TextEncoder();
  const exportedAt = new Date().toISOString();
  let i = 0;
  let first = true;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        enc.encode(
          `{"app":"paragon-governance-prescreen","v":${ARCHIVE_VERSION},"exportedAt":${JSON.stringify(exportedAt)},` +
            `"entries":${JSON.stringify(listing.entries)},"runs":[`,
        ),
      );
    },
    async pull(controller) {
      while (i < withBody.length) {
        const e = withBody[i++];
        const rec = await b.getRecord(e.id).catch(() => null);
        if (!rec) continue;
        controller.enqueue(enc.encode(`${first ? "" : ","}${JSON.stringify({ ...rec, entry: e })}`));
        first = false;
        return;
      }
      controller.enqueue(enc.encode("]}"));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="paragon-history-${exportedAt.slice(0, 10)}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
