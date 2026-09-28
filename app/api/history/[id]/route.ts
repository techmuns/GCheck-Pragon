import { NextResponse } from "next/server";
import { historyBackend, tracked, validId } from "@/lib/historyServer";
import { getRun } from "@/lib/store";
import type { Run } from "@/lib/types";

export const dynamic = "force-dynamic";

// GET /api/history/:id — one past run, for "Open".
//
// The live run when this server still holds it finished — it carries the
// activity log and is exactly what was on screen when it landed — and the
// saved copy otherwise. `live` says which, so the brief can say where it came
// from.
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  if (!validId(params.id)) return NextResponse.json({ error: "Run not found." }, { status: 404 });
  try {
    const entry = await tracked("read a history row", (b) => b.getEntry(params.id));
    const serverId = entry?.serverId ?? params.id;
    const live = getRun(serverId);
    if (entry && live?.brief && live.status === "complete") {
      return NextResponse.json({ entry, run: live, live: true });
    }
    const saved = await tracked("read a saved run", (b) => b.getRecord(params.id));
    if (!saved) return NextResponse.json({ error: "Run not found." }, { status: 404 });
    return NextResponse.json({
      entry: entry ?? saved.entry,
      run: { ...saved.run, events: [] } as Run,
      live: false,
    });
  } catch (err) {
    return NextResponse.json(
      { error: `The shared history could not be read — ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}

// DELETE /api/history/:id — take a run out of the shared record, for everyone.
export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  if (!validId(params.id)) return NextResponse.json({ error: "Run not found." }, { status: 404 });
  try {
    const removed = await tracked("delete a history row", (b) => b.remove(params.id));
    const b = historyBackend();
    return NextResponse.json({ removed, store: { backend: b.kind, durable: b.durable } });
  } catch (err) {
    return NextResponse.json(
      { error: `The run could not be deleted — ${err instanceof Error ? err.message : String(err)}` },
      { status: 503 },
    );
  }
}
