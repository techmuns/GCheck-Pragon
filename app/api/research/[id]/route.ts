import { NextRequest, NextResponse } from "next/server";
import { bearerFrom, rememberRunToken } from "@/lib/hostToken";
import { findRun } from "@/lib/historyServer";

export const dynamic = "force-dynamic";

// GET /api/research/:id — poll a run's status and result.
//
// A run no longer in memory is answered from the shared history, so a poll that
// outlived a restart still finds a run that finished, and the print page — which
// the PDF route drives — can render a brief opened from history.
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const found = await findRun(params.id);
  if (!found) {
    return NextResponse.json({ error: "Run not found." }, { status: 404 });
  }
  // A deep run works for minutes, and the session token it started with can
  // lapse inside that window. The client polls twice a second carrying whatever
  // token the host has most recently given it, so the poll is also how a
  // refreshed token reaches the sources still running. A saved run has nothing
  // left to authenticate, and remembering a token for it would only leak one.
  if (found.live) rememberRunToken(params.id, bearerFrom(req));
  return NextResponse.json(found.run);
}
