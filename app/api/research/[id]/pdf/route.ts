import { NextRequest, NextResponse } from "next/server";
import { findRun } from "@/lib/historyServer";
import { launchBrowser } from "@/lib/collectors/browser";

export const dynamic = "force-dynamic";

/** A filesystem-friendly base name for the downloaded file (no extension).
 *  The variant is in the name because both land in the same downloads folder,
 *  and two files called the same thing are two files you have to open. */
function fileName(company: string, onePager: boolean): string {
  const safe = (company || "").replace(/[^\p{L}\p{N}\-_. ]/gu, "").trim() || "Pre-Screen";
  return `${onePager ? "One-Pager" : "Pre-Screen"} — ${safe}`;
}

// GET /api/research/:id/pdf — render the finished brief to a real PDF and hand
// it back as a direct download (no browser print dialog). Chromium — the same
// one the collectors run on — loads the print page (/print?id=…) under print
// media and exports it, so the file is byte-for-byte the on-screen one-page
// A4-portrait brief (components/BriefPrint), not a second layout.
export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  // Live or saved: a brief opened from the shared history downloads exactly as
  // one just run does, because the print page resolves the run the same way.
  const run = (await findRun(params.id))?.run;
  if (!run) {
    return NextResponse.json({ error: "Run not found." }, { status: 404 });
  }
  if (!run.brief) {
    return NextResponse.json({ error: "This run has no brief yet." }, { status: 409 });
  }

  // Drive our own server over loopback — avoids any external proxy/auth and
  // works the same in the all-in-one and hybrid (backend-serves-pages) deploys.
  const port = process.env.PORT ?? "3000";
  // "onepager" exports the executive sheet alone; anything else is the full
  // record. Both are the same print component over the same brief — the short
  // one is a cut, not a second document, so it cannot drift from the long one.
  const onePager = req.nextUrl.searchParams.get("variant") === "onepager";
  const target =
    `http://127.0.0.1:${port}/print?id=${encodeURIComponent(params.id)}` +
    (onePager ? "&variant=onepager" : "");

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.emulateMedia({ media: "print" });
    await page.goto(target, { waitUntil: "networkidle", timeout: 30_000 });
    // The brief is client-fetched then portalled to <body>; wait for it to land.
    await page.waitForSelector(".pb-page", { state: "attached", timeout: 20_000 });
    // …and for the self-hosted brand faces, so the export can't snapshot the
    // page mid-load and hand back a PDF set in a fallback font.
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    const pdf = await page.pdf({
      printBackground: true,
      // Honour the document's own `@page` sizes — the fixed executive/profile
      // sheets (margin 0) and the flowing continuation (a margined named page).
      // All pages are exported: the report is as long as it needs to be to leave
      // nothing out, and the deterministic page geometry adds no trailing blank.
      preferCSSPageSize: true,
    });

    const name = `${fileName(run.subject.company, onePager)}.pdf`;
    const asciiName = name.replace(/[^\x20-\x7e]/g, "_");
    return new NextResponse(pdf, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not generate the PDF.";
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    await browser.close();
  }
}
