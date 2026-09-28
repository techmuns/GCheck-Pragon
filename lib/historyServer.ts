import { promises as fs } from "fs";
import path from "path";
import {
  ARCHIVE_VERSION,
  byteLength,
  entryFromRun,
  entryFromStart,
  errorEntry,
  finishEntry,
  recordRun,
  snapshotRun,
  type ArchiveEntry,
  type ArchivedRun,
  type ArchivedRunBody,
} from "./archive";
import { env } from "./collectors/env";
import { getRun } from "./store";
import type { Run } from "./types";

// ── The shared history ───────────────────────────────────────────────────────
// One record of every pre-screen, read by everyone who uses Paragon.
//
// It used to live in each browser (lib/archiveStore.ts), so a colleague's run
// was invisible, a brief read on a laptop could not be opened on the desk, and
// the list in the History screen was "what this browser happened to see". The
// server is where every run actually happens, so the server keeps the record:
// a row when a run starts, and the finished run itself when it lands. Nobody
// has to be watching for either to be recorded.
//
// Two places it can be kept, chosen by the environment:
//
//   DATABASE_URL   Postgres — Render Postgres, Neon, Supabase, any of them.
//                  Durable across redeploys and restarts. This is the one to
//                  run in production.
//   (otherwise)    Files on the server's own disk, under HISTORY_DIR or
//                  data/history. Shared by everyone just the same — but on
//                  Render's free plan that disk is wiped by every deploy and
//                  every idle restart, so /api/health says so rather than
//                  letting a history that resets pass for one that does not.
//                  Point HISTORY_DIR at a mounted persistent disk and it holds.
//
// Recording is never allowed to be the reason a run fails: every write here is
// guarded, and a store that is down costs the record, not the pre-screen.
//
// One instance is assumed, as it is everywhere else on the server — the run
// store is an in-memory Map that every poll must reach. That assumption is what
// lets a row still marked "running" be recognised as a run this process does
// not have and never will (see `repairInterrupted`).

/** One saved run past this is stored trimmed rather than whole. A deep run
 *  serialises to a few hundred kilobytes; this is headroom, not a target. */
const RECORD_MAX_BYTES = 3 * 1024 * 1024;
/** Rows the file store keeps. The database keeps everything. */
const FILE_MAX_ENTRIES = 5000;
/** A browser can upload a big history; one request carries at most this much. */
export const IMPORT_MAX_ROWS = 200;
/** Ids come from three places — the server, a browser's run key, the legacy
 *  recent list — and an imported file can claim any of them. They name files on
 *  the disk store, so anything outside this shape is refused. */
const ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;

export function validId(id: unknown): id is string {
  return typeof id === "string" && ID_SHAPE.test(id) && id !== "." && id !== "..";
}

export function validEntry(r: unknown): r is ArchiveEntry {
  const e = r as ArchiveEntry | null;
  return (
    validId(e?.id) &&
    typeof e?.company === "string" &&
    Array.isArray(e?.promoters) &&
    typeof e?.startedAt === "string" &&
    Number.isFinite(Date.parse(e.startedAt)) &&
    (e.serverId === undefined || validId(e.serverId))
  );
}

// ── The two stores ───────────────────────────────────────────────────────────

export interface Listing {
  entries: ArchiveEntry[];
  /** Rows in the whole record — the listing itself is capped. */
  total: number;
  version: string;
}

interface RunningRow {
  id: string;
  serverId?: string;
  startedAt: string;
}

interface Known {
  /** Row ids already present. */
  ids: Set<string>;
  /** Server run ids already recorded, under any row id. */
  serverIds: Set<string>;
  /** Ids deleted from the shared record — row ids and the run ids behind them. */
  deleted: Set<string>;
}

export interface HistoryBackend {
  readonly kind: "postgres" | "file";
  /** Survives a redeploy and a restart. */
  readonly durable: boolean;
  /** Where the record is, for /api/health. Never a credential. */
  readonly where: string;
  list(limit: number): Promise<Listing>;
  /** A cheap fingerprint of the whole record, so a poll that has nothing new
   *  to fetch costs one small query. */
  version(): Promise<string>;
  getEntry(id: string): Promise<ArchiveEntry | null>;
  /** The saved run, by row id or by the server run id it recorded. */
  getRecord(idOrServerId: string): Promise<ArchivedRun | null>;
  /** Write a row only if none exists and it was never deleted. The start of a
   *  run is recorded this way, so a slow start write can never land on top of
   *  the finish and relabel a finished run as running. */
  insertIfAbsent(entry: ArchiveEntry): Promise<boolean>;
  /** Upsert a row, and its saved run when one is given. A row deleted while its
   *  run was still going stays deleted. */
  save(entry: ArchiveEntry, body: ArchivedRunBody | null): Promise<void>;
  /** Attach a saved run to a row that has none — used by imports, which must
   *  add to the record and never overwrite it. */
  attachBody(id: string, body: ArchivedRunBody): Promise<boolean>;
  known(ids: string[], serverIds: string[]): Promise<Known>;
  running(): Promise<RunningRow[]>;
  /** Mark rows still "running" as failed with this message. Rows that have
   *  moved on in the meantime are left alone. */
  interrupt(ids: string[], message: string): Promise<void>;
  remove(id: string): Promise<boolean>;
}

function newestFirst(a: ArchiveEntry, b: ArchiveEntry): number {
  return Date.parse(b.startedAt) - Date.parse(a.startedAt);
}

/**
 * Make an uploaded copy and its row agree on which run they are.
 *
 * A brief is downloaded by its run's id — the print page asks for
 * /api/research/<run.id>, and that is resolved against the rows' server ids.
 * A row that names its server run wins, and the copy is filed under that id; a
 * row that names none adopts the copy's. Without this, a brief uploaded from a
 * browser opened fine and then 404'd on the one button anyone presses next.
 */
function pairBody(row: ArchiveEntry, body: ArchivedRunBody): { body: ArchivedRunBody; serverId?: string } {
  const serverId = row.serverId ?? (validId(body.id) ? body.id : undefined);
  return { body: serverId && body.id !== serverId ? { ...body, id: serverId } : body, serverId };
}

// ── Postgres ─────────────────────────────────────────────────────────────────

const SCHEMA = `
create table if not exists paragon_history (
  id          text primary key,
  server_id   text,
  started_at  timestamptz not null,
  updated_at  timestamptz not null default now(),
  entry       jsonb not null,
  body        text
);
create index if not exists paragon_history_started_idx on paragon_history (started_at desc);
create index if not exists paragon_history_server_idx on paragon_history (server_id);
create table if not exists paragon_history_deleted (
  id  text primary key,
  at  timestamptz not null default now()
);
`;

type Pool = import("pg").Pool;
type PoolCtor = typeof import("pg").Pool;

/**
 * The connection string as given, except where DATABASE_SSL=no-verify asks for
 * an encrypted connection without verifying the certificate — Supabase's pooler
 * presents one signed by its own CA. pg lets an `sslmode` in the URL override
 * the `ssl` option, so it has to come out of the URL for that to take effect.
 */
function connection(url: string): { connectionString: string; ssl?: { rejectUnauthorized: boolean } } {
  if (env.databaseSsl !== "no-verify") return { connectionString: url };
  try {
    const u = new URL(url);
    u.searchParams.delete("sslmode");
    return { connectionString: u.toString(), ssl: { rejectUnauthorized: false } };
  } catch {
    return { connectionString: url, ssl: { rejectUnauthorized: false } };
  }
}

/** Host and database name only — enough to tell which database it is. */
function describeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `postgres://${u.hostname}${u.pathname}`;
  } catch {
    return "postgres";
  }
}

class PostgresHistory implements HistoryBackend {
  readonly kind = "postgres" as const;
  readonly durable = true;
  readonly where: string;
  private pool: Promise<Pool> | null = null;

  constructor(private readonly url: string) {
    this.where = describeUrl(url);
  }

  private db(): Promise<Pool> {
    if (!this.pool) {
      this.pool = (async () => {
        // pg is CommonJS and builds its exports at runtime, so whether `Pool`
        // arrives as a named export or only on `default` depends on who loaded
        // it — Next's server bundle, or Node's own ESM loader under tsx.
        const mod = (await import("pg")) as unknown as { Pool?: PoolCtor; default?: { Pool: PoolCtor } };
        const Ctor = mod.Pool ?? mod.default?.Pool;
        if (!Ctor) throw new Error("the pg driver did not load");
        const pool = new Ctor({ ...connection(this.url), max: 4, idleTimeoutMillis: 30_000 });
        // An idle client dropped by the server (a database restart, a pooler
        // recycling connections) emits here. Unhandled, it takes the process
        // down with every run in flight.
        pool.on("error", (err) => console.error("[history] idle database client failed:", err.message));
        await pool.query(SCHEMA);
        return pool;
      })();
      // A failed connect is not cached: the next call tries again, so a
      // database that was briefly unreachable at boot does not stay "down"
      // until the next deploy.
      this.pool.catch(() => {
        this.pool = null;
      });
    }
    return this.pool;
  }

  async list(limit: number): Promise<Listing> {
    const db = await this.db();
    const [rows, meta] = await Promise.all([
      db.query<{ entry: ArchiveEntry; has_body: boolean; bytes: number }>(
        `select entry, body is not null as has_body, coalesce(length(body), 0)::int as bytes
           from paragon_history order by started_at desc limit $1`,
        [limit],
      ),
      this.meta(db),
    ]);
    return {
      // Whether a saved run exists is read off the column, not off the row's
      // own claim — a row offering an Open with nothing behind it is the one
      // thing this list must never show.
      entries: rows.rows.map((r) => ({ ...r.entry, hasBody: r.has_body, bytes: r.bytes })),
      total: meta.total,
      version: meta.version,
    };
  }

  private async meta(db: Pool): Promise<{ total: number; version: string }> {
    const r = await db.query<{ n: number; t: string }>(
      `select count(*)::int as n,
              coalesce((extract(epoch from max(updated_at)) * 1000)::bigint, 0)::text as t
         from paragon_history`,
    );
    const n = r.rows[0]?.n ?? 0;
    return { total: n, version: `${n}:${r.rows[0]?.t ?? "0"}` };
  }

  async version(): Promise<string> {
    return (await this.meta(await this.db())).version;
  }

  async getEntry(id: string): Promise<ArchiveEntry | null> {
    const db = await this.db();
    const r = await db.query<{ entry: ArchiveEntry; has_body: boolean }>(
      `select entry, body is not null as has_body from paragon_history where id = $1`,
      [id],
    );
    const row = r.rows[0];
    return row ? { ...row.entry, hasBody: row.has_body } : null;
  }

  async getRecord(key: string): Promise<ArchivedRun | null> {
    const db = await this.db();
    const r = await db.query<{ entry: ArchiveEntry; body: string }>(
      `select entry, body from paragon_history
        where (id = $1 or server_id = $1) and body is not null
        order by (id = $1) desc limit 1`,
      [key],
    );
    const row = r.rows[0];
    if (!row) return null;
    try {
      return { v: ARCHIVE_VERSION, entry: { ...row.entry, hasBody: true }, run: JSON.parse(row.body) };
    } catch {
      return null;
    }
  }

  async insertIfAbsent(e: ArchiveEntry): Promise<boolean> {
    const db = await this.db();
    const r = await db.query(
      `insert into paragon_history (id, server_id, started_at, entry)
       select $1::text, $2::text, $3::timestamptz, $4::jsonb
        where not exists (select 1 from paragon_history_deleted d where d.id = $1::text or d.id = $2::text)
       on conflict (id) do nothing
       returning id`,
      [e.id, e.serverId ?? null, e.startedAt, JSON.stringify(e)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async save(e: ArchiveEntry, body: ArchivedRunBody | null): Promise<void> {
    const db = await this.db();
    await db.query(
      `insert into paragon_history (id, server_id, started_at, entry, body, updated_at)
       select $1::text, $2::text, $3::timestamptz, $4::jsonb, $5::text, now()
        where not exists (select 1 from paragon_history_deleted d where d.id = $1::text or d.id = $2::text)
       on conflict (id) do update
          set server_id  = excluded.server_id,
              started_at = excluded.started_at,
              entry      = excluded.entry,
              body       = coalesce(excluded.body, paragon_history.body),
              updated_at = now()`,
      [e.id, e.serverId ?? null, e.startedAt, JSON.stringify(e), body ? JSON.stringify(body) : null],
    );
  }

  async attachBody(id: string, body: ArchivedRunBody): Promise<boolean> {
    const row = await this.getEntry(id);
    if (!row || row.hasBody) return false;
    const { body: fixed, serverId } = pairBody(row, body);
    const text = JSON.stringify(fixed);
    const db = await this.db();
    const r = await db.query(
      `update paragon_history
          set body = $2,
              server_id = coalesce(server_id, $4::text),
              entry = entry || jsonb_build_object('hasBody', true, 'bytes', $3::int)
                            || case when $4::text is null then '{}'::jsonb
                                    else jsonb_build_object('serverId', $4::text) end,
              updated_at = now()
        where id = $1 and body is null`,
      [id, text, text.length, serverId ?? null],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async known(ids: string[], serverIds: string[]): Promise<Known> {
    const db = await this.db();
    const all = [...ids, ...serverIds];
    const [present, deleted] = await Promise.all([
      db.query<{ id: string; server_id: string | null }>(
        `select id, server_id from paragon_history where id = any($1) or server_id = any($2)`,
        [ids, serverIds],
      ),
      db.query<{ id: string }>(`select id from paragon_history_deleted where id = any($1)`, [all]),
    ]);
    return {
      ids: new Set(present.rows.map((r) => r.id)),
      serverIds: new Set(present.rows.flatMap((r) => (r.server_id ? [r.server_id, r.id] : [r.id]))),
      deleted: new Set(deleted.rows.map((r) => r.id)),
    };
  }

  async running(): Promise<RunningRow[]> {
    const db = await this.db();
    const r = await db.query<{ id: string; server_id: string | null; started_at: Date }>(
      `select id, server_id, started_at from paragon_history where entry->>'outcome' = 'running'`,
    );
    return r.rows.map((row) => ({
      id: row.id,
      serverId: row.server_id ?? undefined,
      startedAt: new Date(row.started_at).toISOString(),
    }));
  }

  async interrupt(ids: string[], message: string): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.db();
    await db.query(
      `update paragon_history
          set entry = entry || jsonb_build_object('outcome', 'error', 'error', $2::text),
              updated_at = now()
        where id = any($1) and entry->>'outcome' = 'running'`,
      [ids, message],
    );
  }

  async remove(id: string): Promise<boolean> {
    const db = await this.db();
    const client = await db.connect();
    try {
      await client.query("begin");
      const gone = await client.query<{ server_id: string | null }>(
        `delete from paragon_history where id = $1 returning server_id`,
        [id],
      );
      // The run id is remembered as well as the row id: a browser still holding
      // its own copy of this run under a different key would otherwise upload it
      // straight back.
      const marks = [id, ...gone.rows.flatMap((r) => (r.server_id && r.server_id !== id ? [r.server_id] : []))];
      for (const m of marks) {
        await client.query(
          `insert into paragon_history_deleted (id) values ($1) on conflict (id) do update set at = now()`,
          [m],
        );
      }
      await client.query("commit");
      return (gone.rowCount ?? 0) > 0;
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

// ── Files ────────────────────────────────────────────────────────────────────
// An index of rows plus one file per saved run. Every operation goes through a
// single chain, so two requests landing together cannot interleave a read and a
// write and lose one of them; each write is a temp file renamed into place, so
// a process killed mid-write leaves the previous index rather than half of one.

interface FileIndex {
  v: number;
  entries: ArchiveEntry[];
  deleted: Array<{ id: string; at: number }>;
}

class FileHistory implements HistoryBackend {
  readonly kind = "file" as const;
  readonly durable: boolean;
  readonly where: string;
  private index: FileIndex | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private stamp = Date.now();

  constructor(
    private readonly dir: string,
    durable: boolean,
  ) {
    this.durable = durable;
    this.where = dir;
  }

  private get indexPath(): string {
    return path.join(this.dir, "index.json");
  }

  private bodyPath(id: string): string {
    return path.join(this.dir, "runs", `${id}.json`);
  }

  /** Serialise every operation, and never let one failure poison the chain. */
  private run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    this.chain = next.catch(() => {});
    return next;
  }

  private async load(): Promise<FileIndex> {
    if (this.index) return this.index;
    try {
      const parsed = JSON.parse(await fs.readFile(this.indexPath, "utf8")) as Partial<FileIndex>;
      this.index = {
        v: ARCHIVE_VERSION,
        entries: Array.isArray(parsed.entries) ? parsed.entries.filter(validEntry).sort(newestFirst) : [],
        deleted: Array.isArray(parsed.deleted) ? parsed.deleted.filter((d) => validId(d?.id)) : [],
      };
    } catch {
      this.index = { v: ARCHIVE_VERSION, entries: [], deleted: [] };
    }
    return this.index;
  }

  private async writeAtomic(file: string, text: string): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, text, "utf8");
    await fs.rename(tmp, file);
  }

  private async flush(): Promise<void> {
    const idx = await this.load();
    idx.entries.sort(newestFirst);
    if (idx.entries.length > FILE_MAX_ENTRIES) {
      for (const e of idx.entries.splice(FILE_MAX_ENTRIES)) {
        if (e.hasBody) await fs.rm(this.bodyPath(e.id), { force: true }).catch(() => {});
      }
    }
    this.stamp = Math.max(Date.now(), this.stamp + 1);
    await this.writeAtomic(this.indexPath, JSON.stringify(idx));
  }

  private isDeleted(idx: FileIndex, ...ids: Array<string | undefined>): boolean {
    return idx.deleted.some((d) => ids.includes(d.id));
  }

  list(limit: number): Promise<Listing> {
    return this.run(async () => {
      const idx = await this.load();
      return {
        entries: idx.entries.slice(0, limit),
        total: idx.entries.length,
        version: `${idx.entries.length}:${this.stamp}`,
      };
    });
  }

  version(): Promise<string> {
    return this.run(async () => `${(await this.load()).entries.length}:${this.stamp}`);
  }

  getEntry(id: string): Promise<ArchiveEntry | null> {
    return this.run(async () => (await this.load()).entries.find((e) => e.id === id) ?? null);
  }

  getRecord(key: string): Promise<ArchivedRun | null> {
    return this.run(async () => {
      const idx = await this.load();
      const entry =
        idx.entries.find((e) => e.id === key && e.hasBody) ??
        idx.entries.find((e) => e.serverId === key && e.hasBody);
      if (!entry) return null;
      try {
        const run = JSON.parse(await fs.readFile(this.bodyPath(entry.id), "utf8")) as ArchivedRunBody;
        return { v: ARCHIVE_VERSION, entry, run };
      } catch {
        return null;
      }
    });
  }

  insertIfAbsent(e: ArchiveEntry): Promise<boolean> {
    return this.run(async () => {
      const idx = await this.load();
      if (idx.entries.some((x) => x.id === e.id) || this.isDeleted(idx, e.id, e.serverId)) return false;
      idx.entries.push(e);
      await this.flush();
      return true;
    });
  }

  save(e: ArchiveEntry, body: ArchivedRunBody | null): Promise<void> {
    return this.run(async () => {
      const idx = await this.load();
      if (this.isDeleted(idx, e.id, e.serverId)) return;
      const at = idx.entries.findIndex((x) => x.id === e.id);
      const prev = at >= 0 ? idx.entries[at] : undefined;
      let row = e;
      if (body) {
        const text = JSON.stringify(body);
        await this.writeAtomic(this.bodyPath(e.id), text);
        row = { ...e, hasBody: true, bytes: text.length };
      } else if (prev?.hasBody) {
        row = { ...e, hasBody: true, bytes: prev.bytes };
      } else {
        row = { ...e, hasBody: false, bytes: 0 };
      }
      if (at >= 0) idx.entries[at] = row;
      else idx.entries.push(row);
      await this.flush();
    });
  }

  attachBody(id: string, body: ArchivedRunBody): Promise<boolean> {
    return this.run(async () => {
      const idx = await this.load();
      const at = idx.entries.findIndex((x) => x.id === id);
      if (at < 0 || idx.entries[at].hasBody) return false;
      const { body: fixed, serverId } = pairBody(idx.entries[at], body);
      const text = JSON.stringify(fixed);
      await this.writeAtomic(this.bodyPath(id), text);
      idx.entries[at] = { ...idx.entries[at], serverId, hasBody: true, bytes: text.length };
      await this.flush();
      return true;
    });
  }

  known(ids: string[], serverIds: string[]): Promise<Known> {
    return this.run(async () => {
      const idx = await this.load();
      const want = new Set(ids);
      const wantRun = new Set(serverIds);
      const out: Known = { ids: new Set(), serverIds: new Set(), deleted: new Set() };
      for (const e of idx.entries) {
        if (want.has(e.id)) out.ids.add(e.id);
        if (e.serverId && wantRun.has(e.serverId)) out.serverIds.add(e.serverId);
        if (wantRun.has(e.id)) out.serverIds.add(e.id);
      }
      for (const d of idx.deleted) if (want.has(d.id) || wantRun.has(d.id)) out.deleted.add(d.id);
      return out;
    });
  }

  running(): Promise<RunningRow[]> {
    return this.run(async () =>
      (await this.load()).entries
        .filter((e) => e.outcome === "running")
        .map((e) => ({ id: e.id, serverId: e.serverId, startedAt: e.startedAt })),
    );
  }

  interrupt(ids: string[], message: string): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    return this.run(async () => {
      const idx = await this.load();
      const hit = new Set(ids);
      let changed = false;
      idx.entries = idx.entries.map((e) => {
        if (!hit.has(e.id) || e.outcome !== "running") return e;
        changed = true;
        return { ...e, outcome: "error", error: message };
      });
      if (changed) await this.flush();
    });
  }

  remove(id: string): Promise<boolean> {
    return this.run(async () => {
      const idx = await this.load();
      const row = idx.entries.find((e) => e.id === id);
      idx.entries = idx.entries.filter((e) => e.id !== id);
      const now = Date.now();
      const marks = [id, ...(row?.serverId && row.serverId !== id ? [row.serverId] : [])];
      idx.deleted = [...idx.deleted.filter((d) => !marks.includes(d.id)), ...marks.map((m) => ({ id: m, at: now }))];
      if (row?.hasBody) await fs.rm(this.bodyPath(id), { force: true }).catch(() => {});
      await this.flush();
      return Boolean(row);
    });
  }
}

// ── Which store, and how it is doing ─────────────────────────────────────────

interface Shared {
  backend?: HistoryBackend;
  /** The last failure, for /api/health. Cleared by the next success. */
  lastError?: { at: string; message: string; during: string };
  lastOk?: string;
  /** Start details held until the finish is recorded, so a start write lost to
   *  a database blip can be rebuilt faithfully when the run lands. */
  pending: Map<string, StartMeta>;
  repairedAt: number;
}

const g = globalThis as unknown as { __paragonHistory?: Shared };
const shared: Shared = (g.__paragonHistory ??= { pending: new Map(), repairedAt: 0 });

export function historyBackend(): HistoryBackend {
  if (!shared.backend) {
    const url = env.databaseUrl;
    const dir = env.historyDir;
    shared.backend = url
      ? new PostgresHistory(url)
      : // A directory named in the environment is taken to be a mounted disk
        // someone chose on purpose; the default one inside the app is not.
        new FileHistory(dir || path.join(process.cwd(), "data", "history"), Boolean(dir));
  }
  return shared.backend;
}

/** Tests only: point the module at a store of the caller's choosing. */
export function useHistoryBackend(backend: HistoryBackend | undefined): void {
  shared.backend = backend;
  shared.pending.clear();
  shared.lastError = undefined;
  shared.lastOk = undefined;
  shared.repairedAt = 0;
}

/** Tests only: a store on an explicit directory. */
export function fileHistory(dir: string, durable = true): HistoryBackend {
  return new FileHistory(dir, durable);
}

/** Tests only: a store on an explicit database. */
export function postgresHistory(url: string): HistoryBackend {
  return new PostgresHistory(url);
}

/** Run a store operation, recording how it went. Throws on failure — callers
 *  that must never fail wrap this in `quietly`. */
export async function tracked<T>(during: string, op: (b: HistoryBackend) => Promise<T>): Promise<T> {
  try {
    const out = await op(historyBackend());
    shared.lastOk = new Date().toISOString();
    return out;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    shared.lastError = { at: new Date().toISOString(), message, during };
    console.error(`[history] could not ${during}:`, message);
    throw err;
  }
}

async function quietly(during: string, op: (b: HistoryBackend) => Promise<unknown>): Promise<void> {
  try {
    await tracked(during, op);
  } catch {
    /* recorded for /api/health; the run carries on regardless */
  }
}

export interface HistoryHealth {
  backend: "postgres" | "file";
  durable: boolean;
  where: string;
  ok: boolean;
  lastError?: { at: string; message: string; during: string };
  message: string;
}

export function historyHealth(): HistoryHealth {
  const b = historyBackend();
  const err = shared.lastError;
  const ok = !err || (shared.lastOk !== undefined && shared.lastOk > err.at);
  const message = !ok
    ? `Shared history is failing (${err!.during}: ${err!.message}) — runs still work, but are not being recorded.`
    : b.kind === "postgres"
      ? "Shared history is kept in Postgres."
      : b.durable
        ? `Shared history is kept on disk at ${b.where}.`
        : "Shared history is kept on this server's own disk, which a redeploy or restart on Render's free plan erases. Set DATABASE_URL to a Postgres database to keep it.";
  return { backend: b.kind, durable: b.durable, where: b.where, ok, lastError: ok ? undefined : err, message };
}

// ── Recording runs ───────────────────────────────────────────────────────────

export interface StartMeta {
  /** Exactly what was typed — for a director, the DIN-decorated form, which is
   *  what makes "Run again" re-run the same person. */
  rawQuery: string;
  /** The row this run was screened off, when it was picked from a brief. */
  parentId?: string;
  showInRecent: boolean;
  by?: string;
}

function startEntry(run: Run, meta: StartMeta): ArchiveEntry {
  const createdAt = Date.parse(run.createdAt);
  return {
    ...entryFromStart({
      id: run.id,
      rawQuery: meta.rawQuery,
      subject: run.subject,
      startedAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      parentId: meta.parentId,
      showInRecent: meta.showInRecent,
    }),
    serverId: run.id,
    by: meta.by,
  };
}

/** A row for the run, the moment it is created. */
export async function recordRunStarted(run: Run, meta: StartMeta): Promise<void> {
  shared.pending.set(run.id, meta);
  await quietly("record a run starting", (b) => b.insertIfAbsent(startEntry(run, meta)));
}

/** What is kept of a finished run: all of it, unless it is enormous. */
function bodyFor(run: Run): ArchivedRunBody | null {
  const full = recordRun(run);
  if (!full) return null;
  return byteLength(full) <= RECORD_MAX_BYTES ? full : snapshotRun(run);
}

/**
 * Record how a run ended — called once the workflow has let go of it.
 *
 * Reads the run out of the in-memory store, so it must run while the run is
 * still there; the workflow's own completion is the only caller, and the run
 * store never evicts a run in the same tick it finishes.
 */
export async function recordRunEnded(runId: string): Promise<void> {
  const run = getRun(runId);
  const meta = shared.pending.get(runId);
  shared.pending.delete(runId);
  if (!run || (run.status !== "complete" && run.status !== "error")) return;

  await quietly("record a run finishing", async (b) => {
    const existing = await b.getEntry(runId);
    const prev: ArchiveEntry =
      existing ?? (meta ? startEntry(run, meta) : { ...entryFromRun(runId, run), serverId: run.id });
    const now = Date.now();

    if (run.status === "error") {
      await b.save(errorEntry(prev, run.error ?? "The pre-screen failed.", now), null);
      return;
    }

    const body = bodyFor(run);
    const bytes = body ? byteLength(body) : 0;
    const entry = finishEntry(prev, run, { bytes, hasBody: Boolean(body), bodyFailed: false, now });
    try {
      await b.save(entry, body);
    } catch (err) {
      // The row matters more than the copy. If the run itself will not store,
      // the record still says what it concluded — and says the copy is missing.
      if (!body) throw err;
      await b.save({ ...entry, hasBody: false, bytes: 0, bodyFailed: true }, null);
    }
  });
}

/** How long a process must have been up before a "running" row it does not
 *  hold is taken to be dead. Render overlaps the old and new instance during a
 *  deploy for well under this. */
const REPAIR_GRACE_S = 180;
const REPAIR_EVERY_MS = 30_000;

/**
 * Settle rows that say "running" about runs that are not.
 *
 * A row is written when a run starts and rewritten when it ends — so a restart
 * in between leaves a row claiming a run that no process holds, and it would
 * claim it forever. This process holds every run still in flight (one
 * instance, see the top of the file), so a running row it does not hold, once
 * it has been up long enough for any overlapping instance to have gone, is a
 * run that died. A run it does hold that has ended but whose finish never
 * reached the store is simply recorded again.
 */
export async function repairInterrupted(): Promise<void> {
  const now = Date.now();
  if (now - shared.repairedAt < REPAIR_EVERY_MS) return;
  shared.repairedAt = now;

  await quietly("settle interrupted runs", async (b) => {
    const rows = await b.running();
    if (rows.length === 0) return;
    const bootedAt = now - process.uptime() * 1000;
    const settled = process.uptime() > REPAIR_GRACE_S;

    const restarted: string[] = [];
    const lost: string[] = [];
    for (const row of rows) {
      const live = getRun(row.serverId ?? row.id) ?? getRun(row.id);
      if (live) {
        if (live.status === "complete" || live.status === "error") await recordRunEnded(live.id);
        continue;
      }
      if (!settled) continue;
      if (Date.parse(row.startedAt) < bootedAt) restarted.push(row.id);
      else lost.push(row.id);
    }
    await b.interrupt(restarted, "The server restarted before this run finished — run it again.");
    await b.interrupt(lost, "This run stopped before its result could be saved — run it again.");
  });
}

// ── Reading a past run back ──────────────────────────────────────────────────

/**
 * A run by id, from wherever it still is: the live store first — it carries the
 * activity log and anything still streaming — then the shared history. This is
 * what lets a brief opened from history download its PDF, and a poll that
 * outlived a restart find the run it was waiting on.
 */
export async function findRun(id: string): Promise<{ run: Run; live: boolean } | null> {
  const live = getRun(id);
  if (live) return { run: live, live: true };
  if (!validId(id)) return null;
  try {
    const saved = await tracked("read a saved run", (b) => b.getRecord(id));
    // A saved run has no activity log. An empty one, rather than none, so a
    // screen that reads `events.length` renders instead of throwing.
    if (saved) return { run: { ...saved.run, events: [] } as Run, live: false };
  } catch {
    /* the store is down: the caller answers as it always did for a missing run */
  }
  return null;
}

// ── Import ───────────────────────────────────────────────────────────────────

export interface ImportRowsResult {
  /** Written now. */
  added: string[];
  /** Already in the record — this row, or the same run under another key. */
  present: string[];
  /** Deleted from the shared record by someone; not brought back. */
  deleted: string[];
}

/**
 * Add rows from a browser's old history, or from an exported file.
 *
 * Adds only. A row already present — by its own id, or as the same server run
 * recorded under another key — is left exactly as it is, and a row someone
 * deleted from the shared record stays deleted. The copies of each run follow
 * separately (`importBodies`), because they are the heavy part and a browser
 * sends them one small batch at a time.
 */
export async function importRows(rows: ArchiveEntry[], by?: string): Promise<ImportRowsResult> {
  const b = historyBackend();
  const incoming = rows.filter(validEntry).slice(0, IMPORT_MAX_ROWS);
  const out: ImportRowsResult = { added: [], present: [], deleted: [] };
  if (incoming.length === 0) return out;

  const known = await tracked("check imported rows", () =>
    b.known(
      incoming.map((e) => e.id),
      incoming.flatMap((e) => (e.serverId ? [e.serverId] : [])),
    ),
  );

  for (const e of incoming) {
    if (known.deleted.has(e.id) || (e.serverId && known.deleted.has(e.serverId))) {
      out.deleted.push(e.id);
      continue;
    }
    if (known.ids.has(e.id) || (e.serverId && known.serverIds.has(e.serverId))) {
      out.present.push(e.id);
      continue;
    }
    const row: ArchiveEntry = {
      ...e,
      // A browser's "running" is a run that browser stopped watching — its
      // server is long gone. Saying so, rather than leaving it for the restart
      // repair to call a restart.
      outcome: e.outcome === "running" ? "unknown" : e.outcome,
      by: e.by ?? by,
      hasBody: false,
      bytes: 0,
      bodyFailed: undefined,
    };
    const wrote = await tracked("import a row", () => b.insertIfAbsent(row));
    (wrote ? out.added : out.present).push(e.id);
    // Two rows in one batch can be the same run under two keys.
    if (wrote && e.serverId) known.serverIds.add(e.serverId);
  }
  return out;
}

/** Attach the saved copies to rows that have none. Returns how many landed. */
export async function importBodies(records: unknown[]): Promise<number> {
  const b = historyBackend();
  let stored = 0;
  for (const r of records.slice(0, IMPORT_MAX_ROWS)) {
    const rec = r as Partial<ArchivedRun> | null;
    const id = rec?.entry?.id;
    if (!validId(id) || !rec?.run?.brief || typeof rec.run !== "object") continue;
    if (byteLength(rec.run) > RECORD_MAX_BYTES) continue;
    if (await tracked("import a saved run", () => b.attachBody(id, rec.run as ArchivedRunBody))) stored += 1;
  }
  return stored;
}
