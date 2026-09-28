"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useHostContext } from "@/hooks/useHostContext";
import { loadArchived } from "./archiveStore";
import { listRecent, type ArchiveEntry } from "./archive";
import {
  deleteSharedRun,
  exportSharedHistory,
  fetchSharedRun,
  getSharedHistory,
  hiddenFromRecent,
  hideFromRecent,
  importIntoSharedHistory,
  setHistoryIdentity,
  subscribeSharedHistory,
  type HistoryStatus,
  type ImportResult,
} from "./historyClient";
import type { Run } from "./types";

// ── History, as the screens see it ───────────────────────────────────────────
// One shared record (lib/historyClient.ts, lib/historyServer.ts), read by the
// History screen, the front page's recent list and the rail's count alike. The
// subscription keeps every one of them in step as runs land — this person's or
// anyone else's.

/** What "Open" gave back. */
export interface OpenedRun {
  run: Run;
  entry: ArchiveEntry;
  /** A saved copy rather than the live run — the server finished with it. */
  archived: boolean;
  /** The copy exists only in this browser: a brief from before the history
   *  was shared, whose upload has not landed. Nothing about it can be asked of
   *  the server, so its documents are printed from the page. */
  localOnly?: boolean;
}

export interface UseArchive {
  entries: ArchiveEntry[];
  /** The five most recent subjects anyone has run, less the ones this person
   *  took off their list. */
  recent: ArchiveEntry[];
  /** Rows in the whole record; `entries` holds the newest of them. */
  total: number;
  status: HistoryStatus;
  /** Whether the record survives a redeploy. Null until the server has said. */
  durable: boolean | null;
  /** Why the last refresh failed, when it did. */
  error?: string;
  /** The id currently being opened, so its row can say so. */
  opening: string | null;
  open: (id: string) => Promise<OpenedRun | null>;
  /** Delete the run and its saved brief from the shared record — for everyone. */
  remove: (id: string) => Promise<void>;
  /** Take the subject off this person's recent list. It stays in History. */
  hide: (id: string) => void;
  exportJson: () => Promise<void>;
  importJson: (raw: string) => Promise<ImportResult>;
}

export function useArchive(): UseArchive {
  const [shared, setShared] = useState(getSharedHistory);
  const [opening, setOpening] = useState<string | null>(null);
  // Every call to the history carries the host's session like any other call,
  // and a run is recorded under the name the host gives this person.
  const { session } = useHostContext();

  useEffect(() => {
    setHistoryIdentity(session.token, session.userName ?? session.email ?? null);
  }, [session.token, session.userName, session.email]);

  useEffect(() => subscribeSharedHistory(setShared), []);

  const recent = useMemo(
    () => listRecent(shared.entries.filter((e) => !hiddenFromRecent(e, shared.hidden))),
    [shared.entries, shared.hidden],
  );

  /**
   * Open a past run.
   *
   * The server answers with the live run when it still holds it finished, and
   * with the saved copy otherwise — either way a brief anyone ran opens here,
   * with working downloads. Only when the server has no copy at all is this
   * browser's own asked: a brief from before the history was shared, whose
   * upload has not landed yet.
   */
  const open = useCallback(async (id: string): Promise<OpenedRun | null> => {
    const entry = getSharedHistory().entries.find((e) => e.id === id);
    if (!entry) return null;
    setOpening(id);
    try {
      try {
        const got = await fetchSharedRun(id);
        if (got?.run?.brief) return { run: got.run, entry: got.entry ?? entry, archived: !got.live };
      } catch {
        /* unreachable or timed out — this browser's copy is still worth a look */
      }
      const saved = await loadArchived(id).catch(() => null);
      return saved?.run?.brief ? { run: saved.run, entry, archived: true, localOnly: true } : null;
    } finally {
      setOpening(null);
    }
  }, []);

  const remove = useCallback((id: string) => deleteSharedRun(id), []);

  const hide = useCallback((id: string) => {
    const entry = getSharedHistory().entries.find((e) => e.id === id);
    if (entry) hideFromRecent(entry);
  }, []);

  /**
   * Hand the record over as a file.
   *
   * A download anchor rather than a pre-opened tab. BriefView opens one because
   * its PDF comes back from the server and a popup opened after a round trip is
   * blocked — but `window.open` with `noopener` returns null by specification,
   * so that handle can never be used here, and opening one would only leave a
   * blank tab behind every export.
   */
  const exportJson = useCallback(async () => {
    const blob = await exportSharedHistory();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Paragon history — ${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, []);

  const importJson = useCallback((raw: string) => importIntoSharedHistory(raw), []);

  return {
    entries: shared.entries,
    recent,
    total: shared.total,
    status: shared.status,
    durable: shared.durable,
    error: shared.error,
    opening,
    open,
    remove,
    hide,
    exportJson,
    importJson,
  };
}
