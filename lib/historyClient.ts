import { apiUrl, authHeaders, jsonAuthHeaders } from "./api";
import { subjectKey, type ArchiveEntry, type ArchivedRun } from "./archive";
import { loadArchived, readHistory as readLocalHistory } from "./archiveStore";
import type { Run } from "./types";

// ── The shared history, from the browser's side ──────────────────────────────
// The record lives on the server (lib/historyServer.ts) and everyone using
// Paragon reads the same one. This module is the one copy of it on the page:
// the History screen, the front page's recent list and the rail's count all
// subscribe here, so they cannot disagree about what has been run.
//
// It is kept fresh by a slow poll that sends the version it already holds and
// gets back "unchanged" unless something happened — a colleague's run landing
// shows up within the poll, without every open dashboard re-downloading the
// list twice a minute. A run started here asks for a refresh straight away.
//
// Two things stay in this browser, on purpose:
//
//   · Runs recorded here before the history was shared. They are uploaded once
//     (`carryLocalHistory`) so nobody's past work is lost in the move, and the
//     device copy is left untouched as a fallback.
//   · Which subjects this person took off their recent list. That is a
//     preference about one person's front page, not a fact about the runs —
//     hiding a company for everyone because one person tidied their list would
//     be a small act of vandalism on a shared screen.

export type HistoryStatus = "loading" | "ready" | "unavailable";

export interface SharedHistoryState {
  entries: ArchiveEntry[];
  /** Rows in the whole record; the list itself is capped at the newest 500. */
  total: number;
  status: HistoryStatus;
  /** Whether the server's store survives a redeploy. Null until it has said. */
  durable: boolean | null;
  /** Why the last refresh failed, when it did. What is on screen is kept. */
  error?: string;
  /** Subject → when this person took it off their recent list. */
  hidden: Record<string, number>;
}

const POLL_MS = 20_000;
/** How long to wait for a past run before saying it could not be fetched. The
 *  free backend can take most of a minute to wake. */
const OPEN_TIMEOUT_MS = 45_000;
/** Local rows the server has acknowledged — kept only when the server says its
 *  store is durable, so a history that resets on redeploy is re-seeded from
 *  the browsers that still hold it. */
const CARRIED_KEY = "paragon.runHistory.shared.v1";
const HIDDEN_KEY = "paragon.recentHidden.v1";
const ROWS_PER_BATCH = 100;
const BODY_BATCH_BYTES = 1_500_000;

let state: SharedHistoryState = { entries: [], total: 0, status: "loading", durable: null, hidden: {} };
let version: string | null = null;
let token: string | null = null;
let who: string | null = null;

const listeners = new Set<(s: SharedHistoryState) => void>();
let inflight: Promise<void> | null = null;
let again = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let soonTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenLoaded = false;
let carrying: Promise<void> | null = null;

function set(next: Partial<SharedHistoryState>): void {
  state = { ...state, ...next };
  for (const fn of listeners) {
    try {
      fn(state);
    } catch {
      /* one broken listener must not stop the others */
    }
  }
}

export function getSharedHistory(): SharedHistoryState {
  return state;
}

/** The host's session: the token every call carries, and the name a run is
 *  recorded under. */
export function setHistoryIdentity(nextToken: string | null, name: string | null): void {
  token = nextToken;
  who = name;
}

export function historyIdentity(): string | null {
  return who;
}

function onVisible(): void {
  if (document.visibilityState === "visible") void refreshHistory();
}

export function subscribeSharedHistory(fn: (s: SharedHistoryState) => void): () => void {
  listeners.add(fn);
  if (typeof window !== "undefined") {
    if (!hiddenLoaded) {
      // Read after mount, never during render — localStorage does not exist on
      // the server, and seeding render state from it is a hydration mismatch.
      hiddenLoaded = true;
      set({ hidden: readHidden() });
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (document.visibilityState === "visible") void refreshHistory();
      }, POLL_MS);
      document.addEventListener("visibilitychange", onVisible);
      void refreshHistory();
    }
  }
  fn(state);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}

/** Fetch the record if it has changed. Concurrent calls share one request, and
 *  a call made while one is in flight gets one more afterwards — so a run that
 *  landed mid-request is never missed. */
export function refreshHistory(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      const res = await fetch(apiUrl(`/api/history${version ? `?v=${encodeURIComponent(version)}` : ""}`), {
        headers: authHeaders(token),
        cache: "no-store",
      });
      const body = (await res.json().catch(() => null)) as {
        unchanged?: boolean;
        version?: string;
        entries?: ArchiveEntry[];
        total?: number;
        store?: { durable?: boolean };
        error?: string;
      } | null;
      if (!res.ok || !body) throw new Error(body?.error ?? `The server answered ${res.status}.`);
      const durable = typeof body.store?.durable === "boolean" ? body.store.durable : state.durable;
      if (body.unchanged) {
        set({ status: "ready", durable, error: undefined });
      } else {
        version = body.version ?? null;
        set({
          entries: Array.isArray(body.entries) ? body.entries : [],
          total: typeof body.total === "number" ? body.total : 0,
          status: "ready",
          durable,
          error: undefined,
        });
      }
      void carryLocalHistory();
    } catch (e) {
      // Keep what is on screen. A blip must not blank a list people are reading.
      set({
        status: state.status === "ready" ? "ready" : "unavailable",
        error: e instanceof Error ? e.message : "The server could not be reached.",
      });
    }
  })().finally(() => {
    inflight = null;
    if (again) {
      again = false;
      void refreshHistory();
    }
  });
  return inflight;
}

/** Refresh shortly — after a run starts or lands here, when the server has
 *  just written the row everyone else will see. */
export function refreshHistorySoon(delayMs = 300): void {
  if (typeof window === "undefined") return;
  if (soonTimer) clearTimeout(soonTimer);
  soonTimer = setTimeout(() => {
    soonTimer = null;
    void refreshHistory();
  }, delayMs);
}

// ── Reading and editing ──────────────────────────────────────────────────────

export interface FetchedRun {
  entry: ArchiveEntry;
  run: Run;
  /** The server still holds the live run, rather than only its saved copy. */
  live: boolean;
}

/** One past run. Null when the record has no copy of it; throws when the
 *  server could not be asked. */
export async function fetchSharedRun(id: string): Promise<FetchedRun | null> {
  const res = await fetch(apiUrl(`/api/history/${encodeURIComponent(id)}`), {
    headers: authHeaders(token),
    signal: AbortSignal.timeout(OPEN_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `The server answered ${res.status}.`);
  }
  return (await res.json()) as FetchedRun;
}

/** Take a run out of the shared record — for everyone. The row goes at once;
 *  if the server refuses, it comes back and the error is thrown. */
export async function deleteSharedRun(id: string): Promise<void> {
  const before = state.entries;
  const had = before.some((e) => e.id === id);
  set({ entries: before.filter((e) => e.id !== id), total: Math.max(0, state.total - (had ? 1 : 0)) });
  try {
    const res = await fetch(apiUrl(`/api/history/${encodeURIComponent(id)}`), {
      method: "DELETE",
      headers: authHeaders(token),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `The server answered ${res.status}.`);
    }
  } catch (e) {
    set({ entries: before, total: state.total + (had ? 1 : 0) });
    throw e;
  } finally {
    version = null;
    refreshHistorySoon(0);
  }
}

/** The whole shared record as a file, saved runs included. */
export async function exportSharedHistory(): Promise<Blob> {
  const res = await fetch(apiUrl("/api/history/export"), { headers: authHeaders(token), cache: "no-store" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `The server answered ${res.status}.`);
  }
  return res.blob();
}

// ── Adding to the record ─────────────────────────────────────────────────────

interface UploadOutcome {
  added: string[];
  present: string[];
  deleted: string[];
  briefs: number;
  /** Rows whose saved copy is now on the server, or needed none. */
  settled: Set<string>;
  /** False when the server's store resets on redeploy — nothing is marked done. */
  durable: boolean;
}

async function post(payload: unknown): Promise<{
  added?: string[];
  present?: string[];
  deleted?: string[];
  briefs?: number;
  store?: { durable?: boolean };
}> {
  const res = await fetch(apiUrl("/api/history"), {
    method: "POST",
    headers: jsonAuthHeaders(token),
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `The server answered ${res.status}.`);
  return body;
}

/**
 * Send rows, then the saved copies the server does not have, in small batches.
 *
 * A copy is sent for a row just added, and for a row the server already has
 * without one — which is how an upload cut short by a closed tab finishes on
 * the next visit rather than leaving the record with names and no briefs.
 */
async function upload(
  rows: ArchiveEntry[],
  bodyOf: (id: string) => Promise<ArchivedRun | null>,
  by?: string | null,
): Promise<UploadOutcome> {
  const out: UploadOutcome = { added: [], present: [], deleted: [], briefs: 0, settled: new Set(), durable: true };
  for (let i = 0; i < rows.length; i += ROWS_PER_BATCH) {
    const r = await post({ entries: rows.slice(i, i + ROWS_PER_BATCH), by: by ?? undefined });
    out.added.push(...(r.added ?? []));
    out.present.push(...(r.present ?? []));
    out.deleted.push(...(r.deleted ?? []));
    if (r.store?.durable === false) out.durable = false;
  }

  const listed = new Map(state.entries.map((e) => [e.id, e]));
  const wanted = new Set([
    ...out.added,
    ...out.present.filter((id) => listed.get(id)?.hasBody === false),
  ]);
  for (const id of [...out.present, ...out.deleted]) if (!wanted.has(id)) out.settled.add(id);

  let batch: Array<{ entry: { id: string }; run: unknown }> = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const sent = batch;
    batch = [];
    bytes = 0;
    const r = await post({ runs: sent });
    out.briefs += r.briefs ?? 0;
    for (const s of sent) out.settled.add(s.entry.id);
  };

  for (const row of rows) {
    if (!wanted.has(row.id)) continue;
    const rec = row.hasBody ? await bodyOf(row.id).catch(() => null) : null;
    if (!rec?.run?.brief) {
      out.settled.add(row.id);
      continue;
    }
    const item = { entry: { id: row.id }, run: rec.run };
    const size = JSON.stringify(item).length;
    if (bytes + size > BODY_BATCH_BYTES) await flush();
    batch.push(item);
    bytes += size;
  }
  await flush();
  return out;
}

function readCarried(): Set<string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(CARRIED_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCarried(ids: Set<string>): void {
  try {
    window.localStorage.setItem(CARRIED_KEY, JSON.stringify([...ids]));
  } catch {
    /* worst case the next visit asks the server again, which answers "present" */
  }
}

/**
 * Carry this browser's runs from before the history was shared into it — once,
 * in the background, the first time the shared record loads on this page.
 *
 * Only what the server does not already hold is sent, and the server adds
 * without overwriting, so doing this twice costs a request and nothing else.
 * The device copy is not deleted: it is the fallback if an upload never lands.
 */
export function carryLocalHistory(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (carrying) return carrying;
  carrying = (async () => {
    let local: ArchiveEntry[];
    try {
      local = readLocalHistory();
    } catch {
      return;
    }
    if (local.length === 0) return;

    // A subject taken off the old recent list stays off this person's list.
    // Children are the exception: a row screened off a brief was never on the
    // front page, and that is a property of the run, which travels with it.
    const hides: Record<string, number> = {};
    for (const e of local) {
      if (e.parentId || e.showInRecent) continue;
      const k = subjectKey(e);
      hides[k] = Math.max(hides[k] ?? 0, Date.parse(e.startedAt));
    }
    if (Object.keys(hides).length > 0) mergeHidden(hides);

    const done = readCarried();
    const onServer = new Map<string, ArchiveEntry>();
    for (const e of state.entries) {
      onServer.set(e.id, e);
      if (e.serverId) onServer.set(e.serverId, e);
    }
    const todo = local
      .filter((e) => !done.has(e.id))
      .filter((e) => {
        const there = onServer.get(e.id) ?? (e.serverId ? onServer.get(e.serverId) : undefined);
        // Already shared, and nothing left to send for it.
        return !there || (there.id === e.id && !there.hasBody && e.hasBody);
      })
      .map((e) => ({ ...e, showInRecent: e.parentId ? e.showInRecent : true }));

    if (todo.length === 0) {
      if (state.durable) {
        for (const e of local) done.add(e.id);
        writeCarried(done);
      }
      return;
    }

    try {
      const res = await upload(todo, (id) => loadArchived(id), who);
      if (res.durable && state.durable !== false) {
        for (const e of local) {
          const there = onServer.get(e.id) ?? (e.serverId ? onServer.get(e.serverId) : undefined);
          if (res.settled.has(e.id) || (there && !todo.some((t) => t.id === e.id))) done.add(e.id);
        }
        writeCarried(done);
      }
      if (res.added.length > 0 || res.briefs > 0) {
        version = null;
        refreshHistorySoon(0);
      }
    } catch {
      // Tried again on the next page load. Nothing on this device is touched.
      carrying = null;
    }
  })();
  return carrying;
}

export interface ImportResult {
  added: number;
  skipped: number;
  briefs: number;
}

/** Add an exported file's runs to the shared record. Adds only: a run already
 *  there is left as it is, and one someone deleted stays deleted. */
export async function importIntoSharedHistory(raw: string): Promise<ImportResult> {
  let parsed: { entries?: unknown; runs?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("That file isn’t readable JSON.");
  }
  const rows = (Array.isArray(parsed.entries) ? parsed.entries : []).filter(
    (e): e is ArchiveEntry =>
      typeof (e as ArchiveEntry)?.id === "string" &&
      typeof (e as ArchiveEntry)?.company === "string" &&
      Array.isArray((e as ArchiveEntry)?.promoters) &&
      Number.isFinite(Date.parse((e as ArchiveEntry)?.startedAt)),
  );
  if (rows.length === 0) throw new Error("No history rows in that file.");

  const bodies = new Map<string, ArchivedRun>();
  for (const r of Array.isArray(parsed.runs) ? (parsed.runs as ArchivedRun[]) : []) {
    if (typeof r?.entry?.id === "string" && r.run?.brief) bodies.set(r.entry.id, r);
  }
  const res = await upload(
    rows.map((e) => ({ ...e, hasBody: bodies.has(e.id) })),
    async (id) => bodies.get(id) ?? null,
  );
  version = null;
  refreshHistorySoon(0);
  return { added: res.added.length, skipped: res.present.length + res.deleted.length, briefs: res.briefs };
}

// ── This person's recent list ────────────────────────────────────────────────

function readHidden(): Record<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (kv): kv is [string, number] => typeof kv[1] === "number" && Number.isFinite(kv[1]),
      ),
    );
  } catch {
    return {};
  }
}

function mergeHidden(add: Record<string, number>): void {
  const next = { ...readHidden(), ...state.hidden };
  for (const [k, at] of Object.entries(add)) next[k] = Math.max(next[k] ?? 0, at);
  try {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
  } catch {
    /* kept for this page view at least */
  }
  set({ hidden: next });
}

/** Take a subject off this person's recent list. A later run of it — by anyone
 *  — puts it back, because that run is news. */
export function hideFromRecent(entry: ArchiveEntry): void {
  mergeHidden({ [subjectKey(entry)]: Date.now() });
}

export function hiddenFromRecent(e: ArchiveEntry, hidden: Record<string, number>): boolean {
  const at = hidden[subjectKey(e)];
  return at !== undefined && Date.parse(e.startedAt) <= at;
}
