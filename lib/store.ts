import { promises as fs } from "fs";
import path from "path";
import { defaultConfig } from "./config";
import type { AppConfig, Run, Subject } from "./types";

// ── Config store (file-backed) ─────────────────────────────────────────────
// Config lives in data/config.json so the Phase 4 admin panel can persist
// edits. Seeded from defaults on first read.

const DATA_DIR = path.join(process.cwd(), "data");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

export async function getConfig(): Promise<AppConfig> {
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    // Backfill whole fields an older config file predates (e.g. synthesisPrompt),
    // and merge in any default sources/sections a saved config doesn't yet have
    // (e.g. a source added after a user already persisted their config) — without
    // discarding the user's existing edits.
    return {
      sources: mergeById(parsed.sources, defaultConfig.sources),
      keywords: parsed.keywords ?? defaultConfig.keywords,
      sections: mergeById(parsed.sections, defaultConfig.sections),
      synthesisPrompt: parsed.synthesisPrompt ?? defaultConfig.synthesisPrompt,
    };
  } catch {
    await saveConfig(defaultConfig);
    return defaultConfig;
  }
}

// Keep the saved list (preserving user edits/order) and append any default
// entries whose id isn't already present.
function mergeById<T extends { id: string }>(saved: T[] | undefined, defaults: T[]): T[] {
  if (!saved) return defaults;
  const have = new Set(saved.map((s) => s.id));
  return [...saved, ...defaults.filter((d) => !have.has(d.id))];
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

// ── Run store (in-memory) ──────────────────────────────────────────────────
// Held on globalThis so every route bundle and the fire-and-forget workflow
// share one instance (Next.js gives separate route handlers separate module
// instances otherwise). This is the live run, while it is being worked on; the
// durable record of every run, once it ends, is the shared history
// (lib/historyServer.ts).

interface RunStore {
  runs: Map<string, Run>;
  seq: number;
}

const g = globalThis as unknown as { __paragonRunStore?: RunStore };
const store: RunStore = (g.__paragonRunStore ??= { runs: new Map(), seq: 0 });
const runs = store.runs;

/** How many finished runs to keep. Each holds every collected hit plus the
 *  rendered brief, so an unbounded map is a slow memory leak — on a small
 *  instance, eventually an OOM that takes every in-flight run with it. Enough
 *  history here to re-open or re-download a recent brief. */
const MAX_RUNS = 100;

function newId(): string {
  store.seq += 1;
  // The random tail is for the shared history, which outlives this process: a
  // restart resets the counter, and an id minted twice would file one run's
  // brief under another's row.
  return `run_${Date.now().toString(36)}_${store.seq}${Math.random().toString(36).slice(2, 6)}`;
}

export function createRun(subject: Subject, progressSeed: Run["progress"]): Run {
  const run: Run = {
    id: newId(),
    subject,
    status: "queued",
    createdAt: new Date().toISOString(),
    progress: progressSeed,
  };
  runs.set(run.id, run);
  evictOldRuns();
  return run;
}

/** Drop the coldest runs once over the cap — insertion order is Map's
 *  iteration order, so the first key is the oldest. A run still being worked on
 *  is never evicted, however old: it would strand the user's open page. */
function evictOldRuns(): void {
  if (runs.size <= MAX_RUNS) return;
  for (const [id, run] of runs) {
    if (runs.size <= MAX_RUNS) break;
    if (run.status === "queued" || run.status === "running") continue;
    runs.delete(id);
  }
}

export function getRun(id: string): Run | undefined {
  return runs.get(id);
}

export function updateRun(id: string, patch: Partial<Run>): Run | undefined {
  const existing = runs.get(id);
  if (!existing) return undefined;
  const next = { ...existing, ...patch };
  runs.set(id, next);
  return next;
}
