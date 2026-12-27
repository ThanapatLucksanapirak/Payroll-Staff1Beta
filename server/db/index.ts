// Holds the active data store and lets Settings switch databases at runtime.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseConfig, DatabaseHealth } from "@shared/schema";
import { DATA_DIR, effectiveDatabaseConfig, managedSupabase, saveConfig } from "../config";
import { SqliteStore } from "./sqlite";
import { SupabaseStore } from "./supabase";
import { type DataStore, StoreError } from "./types";

let active: DataStore | null = null;
let activeConfig: DatabaseConfig | null = null;
let initError: string | null = null;
let initPromise: Promise<void> | null = null;
let retrying: Promise<void> | null = null;

export function createStore(cfg: DatabaseConfig): DataStore {
  if (cfg.kind === "sqlite") return new SqliteStore(cfg.path ? path.resolve(DATA_DIR, cfg.path) : path.join(DATA_DIR, "payroll.db"));
  if (cfg.kind === "supabase") return new SupabaseStore(cfg.url, cfg.key);
  const m = managedSupabase();
  if (!m) throw new StoreError("No managed database credentials are available on this server.", 400);
  const proxy = Object.keys(process.env).some((k) => /^CUSTOM_CRED_.+_SUPABASE_CO_(TOKEN|PROXY_AUTH_KEY)$/.test(k) && process.env[k] === m.key);
  return new SupabaseStore(m.url, m.key, { label: `${m.label} (managed)`, proxy });
}

export function initDatabase(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const cfg = effectiveDatabaseConfig();
    let store: DataStore | null = null;
    try {
      store = createStore(cfg);
      await store.init();
      active = store;
      activeConfig = cfg;
      initError = null;
    } catch (err: any) {
      store?.close(); // each retry opens a new one
      initError = err.message;
      activeConfig = cfg;
      console.error("[db] could not connect:", err.message);
    }
  })();
  return initPromise;
}

/** Retry a failed startup connection (e.g. the network was down). One attempt at a time, shared by everyone who asks. */
export function retryInit(): Promise<void> {
  retrying ??= (async () => {
    await initPromise;
    if (active) return;
    initPromise = null;
    await initDatabase();
  })().finally(() => { retrying = null; });
  return retrying;
}

export async function db(): Promise<DataStore> {
  await initDatabase();
  if (!active) {
    await retryInit();
    if (!active) throw new StoreError(`Database is not connected: ${initError ?? "unknown error"}. Check Settings → Database.`, 503);
  }
  return active;
}

/** Close the active store (used on shutdown). */
export function closeDatabase() {
  try { active?.close(); } catch { /* ignore */ }
  active = null;
  initPromise = null;
  checkedAt = failingSince = -Infinity;
}

// ── Can the database be used? (GET /api/health) ─────────────────────────────
/** The page is public, so however many ask, the database is checked at most this often. */
const CHECK_EVERY_MS = 5_000;
/** Answer within this even if the database doesn't: callers give up after 3 to 5 seconds. */
const ANSWER_WITHIN_MS = 2_000;
/** A database that was working may fail for this long before it counts as unusable. */
const HICCUP_MS = 60_000;
let checking: Promise<void> | null = null;
let checkedAt = -Infinity;
/** When the checks started to fail. Null: the last one was good. -Infinity: none has been good yet. */
let failingSince: number | null = -Infinity;

/** What the last check found wrong, so the log says it once. */
let problem: string | null = null;

/** Look whether payroll data can be read and saved, connecting first if the app isn't connected. */
async function checkDatabase() {
  const started = performance.now();
  try {
    await (await db()).check();
    failingSince = problem = null;
  } catch (err: any) {
    failingSince ??= started;
    if (active && err?.message !== problem) console.error("[db] the database can't be used:", err?.message);
    problem = err?.message ?? null;
  }
  checkedAt = performance.now();
}

/** False when the app has no working database: it couldn't connect or upgrade it, or it has been failing for a while. */
export async function databaseUsable(): Promise<boolean> {
  if (!checking && performance.now() - checkedAt >= CHECK_EVERY_MS) checking = checkDatabase().finally(() => { checking = null; });
  if (checking) await Promise.race([checking, new Promise((r) => setTimeout(r, ANSWER_WITHIN_MS).unref())]);
  return !!active && (failingSince === null || performance.now() - failingSince < HICCUP_MS);
}

export function dbStatus() {
  return { config: activeConfig, connected: !!active, error: initError, label: active?.label ?? null, kind: active?.kind ?? activeConfig?.kind ?? null };
}

export async function testDatabase(cfg: DatabaseConfig): Promise<DatabaseHealth> {
  let store: DataStore | null = null;
  const pathProblem = sqlitePathProblem(cfg);
  if (pathProblem) return { ok: false, kind: cfg.kind, label: cfg.kind, latencyMs: null, error: pathProblem, missingTables: [], missingColumns: [], timesheetCount: null };
  try {
    store = createStore(cfg);
    await store.init().catch(() => undefined); // health() reports the specifics
    return await store.health();
  } catch (err: any) {
    return { ok: false, kind: cfg.kind, label: cfg.kind, latencyMs: null, error: err.message, missingTables: [], missingColumns: [], timesheetCount: null };
  } finally {
    if (store && store !== active) store.close();
  }
}

export interface SwitchResult { health: DatabaseHealth; copied: { settings: number; timesheets: number; punches: number } | null }

/**
 * Why a SQLite path can't be used for a switch, or null. The folder must
 * already exist and be writable (a typo shouldn't quietly make a new, empty
 * database somewhere), and the path must not be a folder itself.
 */
export function sqlitePathProblem(cfg: DatabaseConfig): string | null {
  if (cfg.kind !== "sqlite" || !cfg.path) return null;
  const file = path.resolve(DATA_DIR, cfg.path);
  const dir = path.dirname(file);
  let st: fs.Stats | null = null;
  try { st = fs.statSync(file); } catch { /* a new file */ }
  if (st?.isDirectory()) return `${file} is a folder, not a database file. Add a file name, for example ${path.join(file, "payroll.db")}.`;
  let dst: fs.Stats;
  try { dst = fs.statSync(dir); } catch { return `The folder ${dir} doesn't exist. Create it first, or pick a file in an existing folder.`; }
  if (!dst.isDirectory()) return `${dir} isn't a folder.`;
  try { fs.accessSync(dir, fs.constants.W_OK); } catch { return `The app can't write to the folder ${dir}. Check its permissions.`; }
  if (st) { try { fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK); } catch { return `The app can't read and write ${file}. Check its permissions.`; } }
  return null;
}

export async function switchDatabase(cfg: DatabaseConfig, opts: { copyData: boolean }): Promise<SwitchResult> {
  const pathProblem = sqlitePathProblem(cfg);
  if (pathProblem) throw new StoreError(`Nothing was switched: ${pathProblem}`, 400);
  const next = createStore(cfg);
  let openError: string | null = null;
  await next.init().catch((err) => { openError = err?.message ?? String(err); });
  if (openError && cfg.kind === "sqlite") { next.close(); throw new StoreError(`Couldn't open a database at that path: ${openError}`, 400); }
  const health = await next.health();
  if (!health.ok) { next.close(); throw new StoreError(health.error ?? "Could not connect to the database.", 400); }

  let copied: SwitchResult["copied"] = null;
  const prev = active;
  if (prev) {
    const settings = await prev.allSettings();
    if (opts.copyData) {
      const rows = await prev.allTimesheets();
      const timesheets = rows.map(({ updated_at: _u, ...rest }) => rest);
      try {
        // Time-clock punches are copied too, or every clock-in/out would be lost.
        const punches = await prev.allPunches();
        copied = await next.importAll({ settings, timesheets, punches });
      } catch (err: any) {
        next.close();
        throw new StoreError(`Nothing was switched: copying data failed (${err.message}).`, 400);
      }
    } else {
      // Always carry the sign-in accounts so nobody is locked out
      for (const key of ["password_hash", "users"]) {
        const v = settings.find((s) => s.key === key);
        if (v && !(await next.getSetting(key))) await next.setSetting(key, v.value);
      }
    }
  }
  active = next;
  activeConfig = cfg;
  initError = null;
  saveConfig({ database: cfg });
  if (prev && prev !== next) prev.close();
  return { health: await next.health(), copied };
}
