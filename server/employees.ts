// Employee directory for the time clock, one per location. Stored in the
// app_settings key/value table so it works on SQLite and Supabase alike.
import { parsePatch } from "@shared/patch";
import { createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID, scrypt as nodeScrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { employeeKey, normalizeName } from "@shared/engine";
import { rowToDoc } from "@shared/legacy";
import { advanceBalance, advanceSchema } from "@shared/payExtras";
import { type NamedPerson, type SheetRef, ownerOf } from "@shared/portal";
import { type TimesheetDoc, employeeConfigSchema } from "@shared/schema";
import { db } from "./db";
import type { DataStore, TimesheetRow } from "./db/types";
import * as settings from "./settings";
import * as pay from "./pay";
import { verifyHash } from "./passwords";
import { getPinKey } from "./config";
import { actorOf, audit } from "./audit";
import { loginThrottle, passwordKey, recordLogin } from "./auth";
import { getUser, type UserRecord } from "./users";
import type { SyncFields, SyncLink, SyncProvider } from "@shared/employeeSync";
import { normEmail, normPhone } from "@shared/employeeSync";
import { hasPermission } from "./permissions";

const scrypt = promisify(nodeScrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;

export interface StoredEmployee {
  id: string;
  name: string;
  /**
   * Names they were paid under here before a rename. Finalized timesheets keep the
   * name they were paid with, so the staff portal looks for these too.
   */
  formerNames?: string[];
  /** By former name (employeeKey): the timesheets that had it when it was changed. On any other, it may be someone else. */
  formerSheets?: Record<string, string[]>;
  role: string;
  active: boolean;
  pinHash: string | null;
  /**
   * The PIN encrypted (AES-256-GCM) with a key kept only on the server in
   * DATA_DIR/config.json, so owners can look it up after re-entering their
   * password. Absent for PINs set before this existed (only the hash is kept).
   */
  pinEnc?: string | null;
  /** Contact details, kept in step with Square / Toast by the employee sync. */
  email?: string;
  phone?: string;
  /** Links to the same person in Square / Toast (server/employeeSync). Never set from the browser. */
  links?: Partial<Record<SyncProvider, SyncLink>>;
  /**
   * A create sent to Square / Toast whose answer hasn't been seen yet. Saved before
   * sending, so publishing again reuses the same key and can't add them twice.
   */
  pendingCreate?: Partial<Record<SyncProvider, { key: string; at: string; fields?: SyncFields }>>;
  createdAt: string;
  updatedAt: string;
}
/** What the admin app sees: never the PIN hash. */
export interface EmployeeView {
  id: string; name: string; role: string; active: boolean; hasPin: boolean; pinViewable: boolean; createdAt: string; updatedAt: string;
  /** Only for people who manage employees (contact details aren't for every viewer). */
  email?: string; phone?: string; linked?: SyncProvider[];
}
interface Directory {
  salt: string;
  employees: StoredEmployee[];
  /** People who were renamed and have since left: their timesheets still need to be told apart. */
  removed?: NamedPerson[];
}

const key = (siteId: string) => `employees:${siteId}`;
export const PIN_RE = /^\d{4,6}$/;

export const view = (e: StoredEmployee, full = false): EmployeeView => ({
  id: e.id, name: e.name, role: e.role, active: e.active, hasPin: !!e.pinHash, pinViewable: !!e.pinHash && !!e.pinEnc, createdAt: e.createdAt, updatedAt: e.updatedAt,
  ...(full ? { email: e.email ?? "", phone: e.phone ?? "", linked: Object.keys(e.links ?? {}).filter((k) => (e.links as any)[k]) as SyncProvider[] } : {}),
});

// ── Viewable PINs (owners only) ───────────────────────────────────────────────
/** Encrypt a PIN, bound to its location and employee so a value can't be moved to someone else. */
export function encryptPin(pin: string, siteId: string, employeeId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", getPinKey(), iv);
  c.setAAD(Buffer.from(`pin:${siteId}:${employeeId}`));
  const body = Buffer.concat([c.update(pin, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${body.toString("base64url")}.${c.getAuthTag().toString("base64url")}`;
}
/** The PIN, or null when it can't be read (no copy kept, another server's key, tampered). */
export function decryptPin(enc: string | null | undefined, siteId: string, employeeId: string): string | null {
  if (!enc) return null;
  try {
    const [v, iv, body, tag] = enc.split(".");
    if (v !== "v1" || !iv || !body || !tag) return null;
    const d = createDecipheriv("aes-256-gcm", getPinKey(), Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(`pin:${siteId}:${employeeId}`));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    const pin = Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
    return PIN_RE.test(pin) ? pin : null;
  } catch {
    return null;
  }
}

// Small in-memory cache keyed by store; writes go through it so reads after a
// write on this server are always fresh. A short TTL picks up restores.
const TTL = 30_000;
let cache: { store: DataStore; dirs: Map<string, { dir: Directory; at: number }> } | null = null;

async function load(siteId: string): Promise<Directory> {
  const store = await db();
  if (!cache || cache.store !== store) cache = { store, dirs: new Map() };
  const hit = cache.dirs.get(siteId);
  if (hit && Date.now() - hit.at < TTL) return hit.dir;
  let dir: Directory | null = null;
  try { dir = JSON.parse((await store.getSetting(key(siteId))) ?? "null"); } catch { dir = null; }
  if (!dir || typeof dir.salt !== "string" || !Array.isArray(dir.employees)) dir = { salt: randomBytes(16).toString("base64url"), employees: [] };
  cache.dirs.set(siteId, { dir, at: Date.now() });
  return dir;
}

async function save(siteId: string, changed: Directory) {
  const store = await db();
  const dir = releaseNames(changed);
  await store.setSetting(key(siteId), JSON.stringify(dir));
  remember(store, siteId, dir);
}
function remember(store: DataStore, siteId: string, dir: Directory) {
  if (!cache || cache.store !== store) cache = { store, dirs: new Map() };
  cache.dirs.set(siteId, { dir, at: Date.now() });
}

/** A former name that was never on a timesheet, and that someone on the list has now, is only theirs. */
function releaseNames(dir: Directory): Directory {
  const now = new Set(dir.employees.map((e) => employeeKey(e.name)));
  const release = <P extends NamedPerson>(p: P): P => {
    const kept = p.formerNames?.filter((n) => !now.has(employeeKey(n)) || p.formerSheets?.[employeeKey(n)]?.length !== 0);
    return kept?.length === p.formerNames?.length ? p : { ...p, formerNames: kept };
  };
  return { ...dir, employees: dir.employees.map(release), ...(dir.removed ? { removed: dir.removed.map(release) } : {}) };
}

/** Everyone a name on a timesheet can belong to: the staff list, then people who were renamed and have left. */
export async function everyone(siteId: string): Promise<NamedPerson[]> {
  const dir = await load(siteId);
  return [...dir.employees, ...(dir.removed ?? [])];
}

/** Serialise read-modify-write changes per location. */
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(siteId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(siteId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(siteId, next.catch(() => undefined));
  return next;
}

export function invalidateEmployeeCache() { cache = null; }

/** A directory read straight from the database (not the cache), refusing one that can't be read. */
async function loadFresh(siteId: string): Promise<Directory> {
  const store = await db();
  const raw = await store.getSetting(key(siteId));
  if (raw == null) return { salt: randomBytes(16).toString("base64url"), employees: [] };
  let dir: any;
  try { dir = JSON.parse(raw); } catch { dir = null; }
  if (!dir || typeof dir.salt !== "string" || !Array.isArray(dir.employees)) throw err(500, "The employee list couldn't be read. Nothing was changed.");
  return dir;
}

/**
 * Change a location's directory in one step, for the employee sync: under the
 * directory lock, from a fresh read, and checked before it is saved (names unique
 * and at most 80 characters, each Square/Toast person linked to one employee only).
 * `fn` returns the new list, or the same array to change nothing.
 */
export async function mutateDirectory<T>(
  siteId: string,
  fn: (employees: StoredEmployee[]) => { employees: StoredEmployee[]; result: T } | Promise<{ employees: StoredEmployee[]; result: T }>,
  opts: { epoch?: number } = {},
): Promise<T> {
  return withLock(siteId, async () => {
    const dir = await loadFresh(siteId);
    const given = dir.employees.map((e) => ({ ...e }));
    const { employees, result } = await fn(given);
    if (employees === given) return result; // nothing to change
    // Check only what this change adds or alters, so an old odd entry elsewhere
    // in the list can't block every sync.
    const before = new Map(dir.employees.map((e) => [e.id, JSON.stringify(e)]));
    const touched = employees.filter((e) => before.get(e?.id) !== JSON.stringify(e));
    for (const e of touched) {
      if (!e || typeof e.id !== "string" || typeof e.name !== "string" || !e.name || e.name.length > 80) throw err(500, "An employee change was refused because it would have saved a bad entry. Nothing was changed.");
      const k = employeeKey(e.name);
      const clash = employees.find((o) => o !== e && o.id !== e.id && employeeKey(o.name) === k);
      if (clash) throw err(409, `${e.name} is already in the list for this location.`);
      for (const [p, l] of Object.entries(e.links ?? {})) {
        if (!l) continue;
        const other = employees.find((o) => o.id !== e.id && (o.links as any)?.[p]?.externalId === l.externalId && (o.links as any)?.[p]?.scope === l.scope);
        if (other) throw err(409, `${e.name} and ${other.name} would be linked to the same person. Nothing was changed.`);
      }
    }
    // A restore or database switch that started while this was being worked out
    // (even one that has already finished): don't write over it.
    const { maintenanceActive, maintenanceEpoch } = await import("./maintenance");
    if (maintenanceActive() || (opts.epoch !== undefined && maintenanceEpoch() !== opts.epoch)) {
      throw err(409, "A restore or database change happened while this was being prepared, so nothing was saved. Look again and try once more.");
    }
    await save(siteId, { ...dir, employees });
    return result;
  });
}

// ── PIN hashes in backups ─────────────────────────────────────────────────────
// A 4–6 digit PIN hash can be cracked in minutes, so only an owner's backup
// carries them. Anyone else's copy marks each PIN as withheld; restoring that
// file keeps today's PIN for the same employee instead of removing it.
export const isEmployeeDirectoryKey = (k: string) => k.startsWith("employees:");

/** The directory JSON with every PIN hash (and its encrypted copy) taken out. */
export function withholdPins(value: string): string {
  let dir: any;
  try { dir = JSON.parse(value); } catch { return value; }
  if (!dir || !Array.isArray(dir.employees)) return value;
  return JSON.stringify({
    ...dir,
    employees: dir.employees.map((e: any) => (e && e.pinHash ? { ...e, pinHash: null, pinEnc: null, pinWithheld: true } : e)),
  });
}

/**
 * The directory from a backup, with each withheld PIN filled back in from
 * `current` (the directory as it is now) when the same employee is there under
 * the same salt. Otherwise that employee comes back without a PIN, and their
 * name is in `lost` so the restore can say so.
 */
export function restoreWithheldPins(value: string, current: string | null): { value: string; lost: string[] } {
  let dir: any;
  try { dir = JSON.parse(value); } catch { return { value, lost: [] }; }
  if (!dir || !Array.isArray(dir.employees) || !dir.employees.some((e: any) => e?.pinWithheld)) return { value, lost: [] };
  let now: any = null;
  try { now = current ? JSON.parse(current) : null; } catch { now = null; }
  const sameSalt = !!now && typeof now.salt === "string" && now.salt === dir.salt && Array.isArray(now.employees);
  const byId = new Map<string, any>(sameSalt ? now.employees.filter((e: any) => e && typeof e.id === "string").map((e: any) => [e.id, e]) : []);
  const lost: string[] = [];
  const employees = dir.employees.map((e: any) => {
    if (!e?.pinWithheld) return e;
    const { pinWithheld: _w, ...rest } = e;
    const was = byId.get(e.id);
    if (!was?.pinHash) lost.push(String(e.name ?? e.id));
    return { ...rest, pinHash: was?.pinHash ?? null, pinEnc: was?.pinHash ? was.pinEnc ?? null : null };
  });
  return { value: JSON.stringify({ ...dir, employees }), lost };
}

/** PINs are hashed with scrypt and a per-location salt, so a PIN can be looked up (PIN-only sign-in) and kept unique. */
async function hashPin(pin: string, salt: string): Promise<string> {
  return (await scrypt(pin, `kiosk-pin:${salt}`, 32)).toString("base64url");
}
function sameHash(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function listEmployees(siteId: string): Promise<StoredEmployee[]> {
  return (await load(siteId)).employees;
}

export async function getEmployee(siteId: string, id: string): Promise<StoredEmployee | undefined> {
  return (await load(siteId)).employees.find((e) => e.id === id);
}

/** The active employee with this PIN (optionally a specific employee), or null. */
export async function findByPin(siteId: string, pin: string, employeeId?: string): Promise<StoredEmployee | null> {
  if (!PIN_RE.test(pin)) return null;
  const dir = await load(siteId);
  const h = await hashPin(pin, dir.salt);
  const match = dir.employees.find((e) => e.active && e.pinHash && sameHash(e.pinHash, h) && (!employeeId || e.id === employeeId));
  return match ?? null;
}

/** Does any employee at the location (active or not) use this PIN? */
export async function pinInUse(siteId: string, pin: string): Promise<boolean> {
  if (!PIN_RE.test(pin)) return false;
  const dir = await load(siteId);
  const h = await hashPin(pin, dir.salt);
  return dir.employees.some((e) => e.pinHash && sameHash(e.pinHash, h));
}

/** Is this the location's kiosk manager PIN? (Same key and hash input as kiosk.ts.) */
async function isManagerPin(siteId: string, pin: string): Promise<boolean> {
  const stored = await (await db()).getSetting(`kiosk_manager_pin:${siteId}`);
  return !!stored && (await verifyHash(`kiosk-manager:${pin}`, stored));
}

const err = (status: number, message: string) => Object.assign(new Error(message), { status });
/** A name that can't be used as asked. The routes send the code along, so the page can offer a way on. */
export class NameConflict extends Error {
  status = 409;
  constructor(public code: "pay_history" | "former_name" | "rename_conflict", message: string) { super(message); }
}

/** Someone (on the list, or gone) who had this name before a rename. */
export const formerHolder = (people: NamedPerson[], name: string, selfId: string | null = null) =>
  people.find((p) => p.id !== selfId && p.formerNames?.some((n) => employeeKey(n) === employeeKey(name)));

/**
 * Pay history and finalized statements belong to whoever has the name. So a name that
 * already has some is only given out once someone has said it's the same person, and
 * never when it belongs to someone who has a newer name.
 */
function checkHistory(dir: Directory, selfId: string | null, name: string, history: Map<string, string>, samePerson: boolean) {
  const k = employeeKey(name);
  const from = history.get(k);
  const was = formerHolder([...dir.employees, ...(dir.removed ?? [])], name, selfId);
  if (was && (from || was.formerSheets?.[k]?.length)) {
    throw new NameConflict("former_name", dir.removed?.includes(was)
      ? `${name} was renamed to ${was.name} before leaving. If this is the same person, add them as ${was.name}. If not, use a slightly different name.`
      : `${was.name} is already on the list and used to be called ${name}. If this is someone else, use a slightly different name.`);
  }
  if (from && !samePerson) throw new NameConflict("pay_history", `${name} already has pay history here (${from}). If this is someone else, use a slightly different name.`);
}

/** Someone who left under this name and is back: they keep their former names. */
function welcomeBack(dir: Directory, e: StoredEmployee, samePerson: boolean): Directory {
  const back = samePerson ? dir.removed?.find((r) => employeeKey(r.name) === employeeKey(e.name)) : undefined;
  if (!back) return dir;
  e.formerNames = [...(e.formerNames ?? []), ...(back.formerNames ?? [])];
  e.formerSheets = { ...back.formerSheets, ...e.formerSheets };
  return { ...dir, removed: dir.removed!.filter((r) => r !== back) };
}
const MANAGER_CLASH = "That's this location's kiosk manager PIN. Choose a different one.";

async function checkUnique(dir: Directory, selfId: string | null, name: string, pinHash: string | null) {
  const k = employeeKey(name);
  if (dir.employees.some((e) => e.id !== selfId && employeeKey(e.name) === k)) throw err(409, `${name} is already in the list for this location.`);
  if (pinHash && dir.employees.some((e) => e.id !== selfId && e.pinHash === pinHash)) throw err(409, "Another employee at this location already uses that PIN. Choose a different one.");
}

export const employeeInputSchema = z.object({
  name: z.string().trim().min(1, "Enter a name.").max(80),
  pin: z.string().trim().regex(PIN_RE, "The PIN must be 4 to 6 digits.").nullable().optional(),
  role: z.string().trim().max(60).default(""),
  active: z.boolean().default(true),
  email: z.string().trim().max(120).refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Enter a valid email address, or leave it empty.").optional(),
  phone: z.string().trim().max(30).refine((v) => !v || !!normPhone(v), "Enter a valid phone number, or leave it empty.").optional(),
});

/** `samePerson`: someone confirmed that the pay history under this name is theirs. */
interface NameOptions { samePerson?: boolean; history?: Map<string, string> }

export async function createEmployee(siteId: string, input: z.input<typeof employeeInputSchema>, opts: NameOptions = {}): Promise<StoredEmployee> {
  const data = employeeInputSchema.parse(input);
  return withLock(siteId, async () => {
    const dir = await load(siteId);
    const name = normalizeName(data.name);
    const pinHash = data.pin ? await hashPin(data.pin, dir.salt) : null;
    await checkUnique(dir, null, name, pinHash);
    if (data.pin && (await isManagerPin(siteId, data.pin))) throw err(409, MANAGER_CLASH);
    checkHistory(dir, null, name, opts.history ?? (await payHistory(siteId)), !!opts.samePerson);
    const now = new Date().toISOString();
    const id = `emp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const e: StoredEmployee = { id, name, role: data.role, active: data.active, pinHash, pinEnc: data.pin ? encryptPin(data.pin, siteId, id) : null, createdAt: now, updatedAt: now };
    if (data.email) e.email = normEmail(data.email);
    if (data.phone) e.phone = normPhone(data.phone);
    const known = welcomeBack(dir, e, !!opts.samePerson);
    await save(siteId, { ...known, employees: [...dir.employees, e] });
    return e;
  });
}

export async function updateEmployee(siteId: string, id: string, patch: Partial<z.input<typeof employeeInputSchema>>, opts: NameOptions = {}): Promise<StoredEmployee> {
  const data = parsePatch(employeeInputSchema, patch);
  return withLock(siteId, async () => {
    const dir = await load(siteId);
    const cur = dir.employees.find((e) => e.id === id);
    if (!cur) throw err(404, "Employee not found.");
    const next: StoredEmployee = { ...cur, updatedAt: new Date().toISOString() };
    if (data.name !== undefined) next.name = normalizeName(data.name);
    if (data.role !== undefined) next.role = data.role;
    if (data.active !== undefined) next.active = data.active;
    if (data.email !== undefined) next.email = normEmail(data.email);
    if (data.phone !== undefined) next.phone = normPhone(data.phone);
    if (data.pin !== undefined) {
      next.pinHash = data.pin ? await hashPin(data.pin, dir.salt) : null;
      next.pinEnc = data.pin ? encryptPin(data.pin, siteId, id) : null;
    }
    await checkUnique(dir, id, next.name, data.pin ? next.pinHash : null);
    if (data.pin && (await isManagerPin(siteId, data.pin))) throw err(409, MANAGER_CLASH);
    const changed = (d = dir) => ({ ...d, employees: dir.employees.map((e) => (e.id === id ? next : e)) });
    const [was, now] = [employeeKey(cur.name), employeeKey(next.name)];
    if (was === now) { await save(siteId, changed()); return next; }
    // A rename: no timesheet is being finalized and no pay record changed while this runs.
    return pay.whilePayIsStill(siteId, async () => {
      const sheets = await sheetNames(siteId);
      const former = (cur.formerNames ?? []).filter((n) => employeeKey(n) !== now);
      // Going back to their own former name needs no question, unless it has been on a timesheet since.
      const own = former.length < (cur.formerNames ?? []).length;
      const mine = cur.formerSheets?.[now];
      if (!own || (mine && sheets.some((s) => !mine.includes(s.id) && s.names.includes(now)))) {
        checkHistory(dir, id, next.name, await payHistory(siteId, sheets), !!opts.samePerson);
      }
      const people = [...dir.employees, ...(dir.removed ?? [])];
      // Timesheets with the old name, and the open ones that show it because they have an even older one
      // (a tab may still save it).
      const theirs = new Set([was, ...(cur.formerNames ?? []).map(employeeKey)]);
      const had = sheets.filter((s) => s.names.some((k) => {
        const o = theirs.has(k) && (k === was || !s.final) ? ownerOf(k, s, people) : null;
        return !!o?.sure && o.person.id === id;
      })).map((s) => s.id);
      next.formerNames = [...former.filter((n) => employeeKey(n) !== was), cur.name];
      next.formerSheets = Object.fromEntries([...Object.entries(cur.formerSheets ?? {}).filter(([k]) => k !== now), [was, had]]);
      await saveRename(siteId, changed(welcomeBack(dir, next, !!opts.samePerson)), await moveRecords(siteId, cur.name, next.name));
      return next;
    });
  });
}

// ── Renaming: pay records follow the name ─────────────────────────────────────
// Saved rates, rate history, advances and standing items are matched to a person by
// name, so a rename moves them to the new name. Timesheets are never written: a
// finalized one is what was paid, and any other gets today's names when it is opened,
// copied or finalized (currentNames). Which timesheets had the old name is kept with
// the person, because the same name on a later one may be somebody else.
const parsed = (raw: string | null | undefined): any => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };

/** A timesheet and the names on it (as employeeKey). */
interface SheetNames extends SheetRef { final: boolean; trashed: boolean; names: string[] }
const docNames = (d: TimesheetDoc) => [...d.shifts.map((s) => s.employee), ...d.employees.map((e) => e.name), ...d.manualEmployees.map((m) => m.name)];

/** Every name on a stored timesheet. Read straight from the row, because opening it properly checks every shift and takes far longer. */
function namesOn(row: TimesheetRow, open: () => TimesheetDoc): string[] {
  const list = (v: unknown, field: string) => (Array.isArray(v) ? v : []).map((x: any) => String(x?.[field] ?? ""));
  const saved = [...list(row.wages_json, "name"), ...list(row.manual_employees_json, "name")];
  const paid = list(row.result_json?.employees, "name");
  const names = !(row.meta_json?.version >= 2) || !Array.isArray(row.meta_json.shifts)
    ? [...docNames(open()), ...saved, ...paid] // from the app's first version
    : [...list(row.meta_json.shifts, "employee"), ...saved, ...(row.meta_json.status === "final" ? paid : [])];
  return [...new Set([...new Set(names)].map(employeeKey))].filter(Boolean);
}

// Names by timesheet, for the version they were read from. A save gives a timesheet a new
// updated_at, so an entry can't outlive a change. One saved in the last moments isn't kept:
// it could change again within the same millisecond.
const SETTLED_MS = 2_000;
let known: { store: DataStore; sheets: Map<string, { version: string; siteId: string; names: SheetNames }>; looked: Set<string> } | null = null;
const versionOf = (updatedAt: string | null | undefined, createdAt: string) => `${updatedAt ?? ""}|${createdAt}`;

/** Every timesheet at a location, the Trash included, with the names on it (unreadable ones left out). */
async function sheetNames(siteId: string): Promise<SheetNames[]> {
  const store = await db();
  if (known?.store !== store) known = { store, sheets: new Map(), looked: new Set() };
  known.looked.add(siteId);
  const memo = known.sheets;
  const def = await settings.defaultSiteId();
  const site = await settings.getSite(siteId);
  if (!site) return [];
  const list = (await store.listTimesheets()).filter((t) => (t.siteId ?? def) === siteId);
  const out: SheetNames[] = [];
  const read = async (id: string) => {
    const row = await store.getTimesheet(id);
    if (!row) return;
    try {
      const names = namesOn(row, () => rowToDoc(row, { defaultSiteId: site.id, rules: site.rules }));
      const s: SheetNames = { id: row.id, createdAt: row.created_at, final: row.meta_json?.status === "final", trashed: !!row.meta_json?.deletedAt, names };
      out.push(s);
      if (Date.now() - Date.parse(row.updated_at ?? row.created_at) > SETTLED_MS) memo.set(id, { version: versionOf(row.updated_at, row.created_at), siteId, names: s });
    } catch { /* unreadable row */ }
  };
  const missing: string[] = [];
  for (const t of list) {
    const m = memo.get(t.id);
    if (m && m.version === versionOf(t.updatedAt, t.createdAt)) out.push(m.names); else missing.push(t.id);
  }
  for (let i = 0; i < missing.length; i += 4) {
    await Promise.all(missing.slice(i, i + 4).map(read));
    await new Promise((r) => setImmediate(r)); // let everyone else have a turn
  }
  const here = new Set(list.map((t) => t.id));
  for (const [id, m] of memo) if (m.siteId === siteId && !here.has(id)) memo.delete(id);
  return out;
}

/**
 * A timesheet with the names people have now, when it already had their former name at
 * the time of the rename. Left as it is: a former name that came in later, and one that
 * is there together with the new name (both are for a person to sort out).
 */
export async function currentNames(doc: TimesheetDoc, sheet: SheetRef): Promise<TimesheetDoc> {
  const people = await everyone(doc.siteId);
  let out = doc;
  for (const n of new Set(docNames(doc))) {
    const o = ownerOf(n, sheet, people);
    const to = o?.sure ? o.person.name : n;
    if (employeeKey(to) === employeeKey(n) || docNames(out).some((x) => employeeKey(x) === employeeKey(to))) continue;
    out = renameInDoc(out, employeeKey(n), to);
  }
  return out;
}

/**
 * Before a timesheet is saved: hours under a former name that weren't on it before, for that
 * person, came in after the rename. They may be somebody else's, so on this timesheet the
 * name no longer stands for the person who had it.
 */
export async function noteLateNames(doc: TimesheetDoc, row: TimesheetRow, open: () => Promise<TimesheetDoc>) {
  if (!(row.meta_json?.version >= 2)) return; // the first version's shifts have no lasting ids
  const siteId = doc.siteId;
  /** The shifts and hand-typed people under any of these names. */
  const ids = (d: TimesheetDoc, keys: string[]) => [...d.shifts.filter((s) => keys.includes(employeeKey(s.employee))), ...d.manualEmployees.filter((m) => keys.includes(employeeKey(m.name)))].map((x) => x.id);
  const used = (await everyone(siteId)).flatMap((p) => (p.formerNames ?? []).map(employeeKey)
    .filter((k) => p.formerSheets?.[k]?.includes(row.id)).map((k) => ({ p, k, now: ids(doc, [k]) }))).filter((x) => x.now.length);
  if (!used.length) return;
  const saved = await open();
  const late = used.filter(({ p, now }) => {
    const theirs = new Set(ids(saved, [p.name, ...p.formerNames!].map(employeeKey)));
    return !now.some((id) => theirs.has(id));
  });
  if (!late.length) return;
  await withLock(siteId, async () => {
    const dir = await load(siteId);
    const drop = <P extends NamedPerson>(p: P): P => {
      const keys = late.filter((x) => x.p.id === p.id).map((x) => x.k);
      return keys.length ? { ...p, formerSheets: Object.fromEntries(Object.entries(p.formerSheets ?? {}).map(([k, list]) => [k, keys.includes(k) ? list.filter((id) => id !== row.id) : list])) } : p;
    };
    await save(siteId, { ...dir, employees: dir.employees.map(drop), ...(dir.removed ? { removed: dir.removed.map(drop) } : {}) });
  });
}

function renameInDoc(d: TimesheetDoc, fromKey: string, to: string): TimesheetDoc {
  const name = (n: string) => (employeeKey(n) === fromKey ? to : n);
  return {
    ...d,
    shifts: d.shifts.map((s) => ({ ...s, employee: name(s.employee) })),
    employees: d.employees.map((e) => ({ ...e, name: name(e.name) })),
    manualEmployees: d.manualEmployees.map((m) => ({ ...m, name: name(m.name) })),
    ...(d.payExtras ? { payExtras: {
      ...d.payExtras,
      recurring: d.payExtras.recurring.map((r) => ({ ...r, employee: name(r.employee) })),
      advances: d.payExtras.advances.map((a) => ({ ...a, employee: name(a.employee) })),
    } } : {}),
  };
}

/**
 * Why a timesheet (after currentNames) can't be finalized: it pays someone under a former
 * name, so their rate, standing items and advances, which have the new name, would be missed.
 * It never says who it is: hours that came in after the rename may be somebody else's.
 */
export async function formerNameProblem(siteId: string, sheet: SheetRef | null, paid: string[]): Promise<string | null> {
  const people = await everyone(siteId);
  const said = paid.flatMap((n) => {
    const o = ownerOf(n, sheet, people);
    if (!o || employeeKey(o.person.name) === employeeKey(n)) return [];
    return `${n} was renamed to ${o.person.name}. On the Shifts tab, use Rename / merge: pick ${o.person.name} for the same person, or a slightly different name for someone else.`;
  });
  return said.length ? said.join(" ") : null;
}

/** Refuses to save a pay record under a name that was changed: no timesheet would ever use it. */
export async function refuseFormerNames(siteId: string, names: string[]) {
  const people = await everyone(siteId);
  for (const n of names) {
    const o = ownerOf(n, null, people);
    if (o && !o.sure) throw new NameConflict("former_name", `Nothing was saved. ${normalizeName(n)} was renamed to ${o.person.name}. Use ${o.person.name}, or a slightly different name for someone else.`);
  }
}

/**
 * The pay records with a new name, ready to save. Refuses when both names hold records
 * that can't be joined without guessing a rate or taking something twice.
 */
async function moveRecords(siteId: string, from: string, to: string): Promise<{ key: string; value: string }[]> {
  const [a, b] = [employeeKey(from), employeeKey(to)];
  const wagesKey = `saved_wages:${siteId}`; // as server/settings.ts keeps them, with the first version's key as fallback
  const keys = [wagesKey, ...(siteId === settings.LEGACY_SITE_ID ? ["saved_wages"] : []), pay.PAY_KEYS.rates(siteId), pay.PAY_KEYS.advances(siteId), pay.PAY_KEYS.settings(siteId)];
  const values = await (await db()).getSettings(keys);
  const out: { key: string; value: string }[] = [];
  const both: string[] = [];
  const is = (k: string) => (x: any) => employeeKey(String(x?.name ?? x?.employee ?? "")) === k;

  const wages = parsed(values[wagesKey] ?? values.saved_wages);
  if (Array.isArray(wages) && wages.some(is(a))) {
    const rate = (e: any) => JSON.stringify(employeeConfigSchema.safeParse({ ...e, name: "-", adjustments: {}, bonuses: [], deductions: [] }).data ?? e);
    if (wages.some(is(b)) && rate(wages.findLast(is(a))) !== rate(wages.findLast(is(b)))) both.push("a saved rate");
    out.push({ key: wagesKey, value: JSON.stringify(wages.filter((e) => !is(b)(e)).map((e) => (is(a)(e) ? { ...e, name: to } : e))) });
  }
  const rates = parsed(values[pay.PAY_KEYS.rates(siteId)]);
  if (rates?.[a]) {
    const { [a]: mine, [b]: theirs, ...rest } = rates;
    const segs = (x: any) => (x?.history?.length ? JSON.stringify(x.history) : "");
    if (segs(mine) && segs(theirs) && segs(mine) !== segs(theirs)) both.push("earlier rates");
    out.push({ key: pay.PAY_KEYS.rates(siteId), value: JSON.stringify({ ...rest, [b]: { ...(segs(mine) || !theirs ? mine : theirs), name: to } }) });
  }
  const advances = parsed(values[pay.PAY_KEYS.advances(siteId)]);
  if (Array.isArray(advances) && advances.some(is(a))) {
    const owes = (k: string) => advances.filter(is(k)).some((x) => { const p = advanceSchema.safeParse(x); return p.success && advanceBalance(p.data).remaining > 0; });
    if (owes(a) && owes(b)) both.push("an advance still owed");
    out.push({ key: pay.PAY_KEYS.advances(siteId), value: JSON.stringify(advances.map((x) => (is(a)(x) ? { ...x, employee: to } : x))) });
  }
  const ps = parsed(values[pay.PAY_KEYS.settings(siteId)]);
  if (Array.isArray(ps?.recurring) && ps.recurring.some(is(a))) {
    const on = (k: string) => ps.recurring.some((x: any) => is(k)(x) && x.active !== false);
    if (on(a) && on(b)) both.push("a standing bonus or deduction");
    out.push({ key: pay.PAY_KEYS.settings(siteId), value: JSON.stringify({ ...ps, recurring: ps.recurring.map((x: any) => (is(a)(x) ? { ...x, employee: to } : x)) }) });
  }
  if (both.length) throw new NameConflict("rename_conflict", `${from} and ${to} each have ${both.join(" and ")}. Make them match or remove one first, so nobody is paid the wrong amount.`);

  return out;
}

/**
 * Save a rename: the staff list and the pay records go to the database together, as one
 * transaction (SQLite) or one request (Supabase), so all of them change or none do.
 */
async function saveRename(siteId: string, changed: Directory, records: { key: string; value: string }[]) {
  const store = await db();
  const dir = releaseNames(changed);
  const list = JSON.stringify(dir);
  try {
    await store.importAll({ settings: [...records, { key: key(siteId), value: list }], timesheets: [] });
  } catch (e) {
    cache?.dirs.delete(siteId); // read it again, whatever is there now
    // Over a network the answer can get lost after everything was saved.
    if (store.kind === "sqlite" || (await store.getSetting(key(siteId)).catch(() => null)) !== list) throw e;
  }
  remember(store, siteId, dir);
}

/**
 * Names with pay history at this location, and where it is: saved rates, rate
 * history, advances, standing items and timesheets.
 */
export async function payHistory(siteId: string, sheets?: SheetNames[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const add = (name: unknown, from: string) => {
    const k = employeeKey(String(name ?? ""));
    if (k && !out.has(k)) out.set(k, from);
  };
  for (const w of await settings.getWageProfile(siteId)) add(w.name, "saved rates");
  for (const r of Object.values(await pay.getRateHistory(siteId))) add(r.name, "rate history");
  for (const a of await pay.getAdvances(siteId)) add(a.employee, "advances");
  for (const r of (await pay.getPaySettings(siteId)).recurring) add(r.employee, "standing bonuses or deductions");
  const all = sheets ?? (await sheetNames(siteId));
  const kept = all.filter((s) => !s.trashed);
  for (const s of kept) if (s.final) for (const n of s.names) add(n, "finalized timesheets");
  for (const s of kept) for (const n of s.names) add(n, "timesheets");
  // One in the Trash can be restored, with the name still on it.
  for (const s of all) for (const n of s.names) add(n, "a timesheet in the Trash");
  for (const r of (await load(siteId)).removed ?? []) if (Object.values(r.formerSheets ?? {}).some((x) => x.length)) add(r.name, "timesheets under an earlier name");
  return out;
}

/** Give an active employee this PIN unless they already have one (or are gone or inactive): true when it was set. */
async function setPinIfNone(siteId: string, id: string, pin: string): Promise<boolean> {
  return withLock(siteId, async () => {
    const dir = await load(siteId);
    const cur = dir.employees.find((e) => e.id === id);
    if (!cur || !cur.active || cur.pinHash) return false;
    const pinHash = await hashPin(pin, dir.salt);
    await checkUnique(dir, id, cur.name, pinHash);
    if (await isManagerPin(siteId, pin)) throw err(409, MANAGER_CLASH);
    const next: StoredEmployee = { ...cur, pinHash, pinEnc: encryptPin(pin, siteId, id), updatedAt: new Date().toISOString() };
    await save(siteId, { ...dir, employees: dir.employees.map((e) => (e.id === id ? next : e)) });
    return true;
  });
}

/** Serialise "Give everyone a PIN" per location (separate from the directory lock it uses inside). */
const generateLocks = new Map<string, Promise<unknown>>();
function withGenerateLock<T>(siteId: string, fn: () => Promise<T>): Promise<T> {
  const prev = generateLocks.get(siteId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  generateLocks.set(siteId, next.catch(() => undefined));
  return next;
}

/** Called after an employee is removed (face data is deleted with them). */
export const employeeRemovedHooks: ((siteId: string, employeeId: string) => void | Promise<void>)[] = [];

export async function deleteEmployee(siteId: string, id: string): Promise<boolean> {
  const removed = await withLock(siteId, async () => {
    const dir = await load(siteId);
    const gone = dir.employees.find((e) => e.id === id);
    if (!gone) return false;
    const { name, formerNames, formerSheets, updatedAt } = gone;
    if (formerNames?.length) await renamePunches(siteId, id, name);
    await save(siteId, {
      ...dir, employees: dir.employees.filter((e) => e.id !== id),
      ...(formerNames?.length ? { removed: [...(dir.removed ?? []), { id, name, formerNames, formerSheets, updatedAt }] } : {}),
    });
    return true;
  });
  if (removed) {
    for (const hook of employeeRemovedHooks) {
      try { await hook(siteId, id); } catch (err: any) { console.error(`[employees] clean-up after removing ${id} failed: ${err?.message ?? err}`); }
    }
  }
  return removed;
}

/**
 * Hours of someone who is no longer on the list come in under the name on their punches.
 * Put the name their pay records have on the ones a timesheet can still be made from.
 */
async function renamePunches(siteId: string, employeeId: string, name: string) {
  try {
    const store = await db();
    const from = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const old = (await store.listPunches({ siteId, employeeId, from, limit: 20_000 })).filter((p) => employeeKey(p.employeeName) !== employeeKey(name));
    for (let i = 0; i < old.length; i += 10) await Promise.all(old.slice(i, i + 10).map((p) => store.updatePunch(p.id, { employeeName: name })));
  } catch (e: any) { console.error(`[employees] couldn't put the new name on the punches of ${employeeId}: ${e?.message ?? e}`); }
}

/** Names already used at this location (saved wages and recent timesheets) that are not in the directory yet. */
export async function nameSuggestions(siteId: string): Promise<{ name: string; from: string }[]> {
  const store = await db();
  const existing = new Set([...(await listEmployees(siteId)).map((e) => e.name), ...(await everyone(siteId)).flatMap((p) => p.formerNames ?? [])].map(employeeKey));
  const found = new Map<string, { name: string; from: string }>();
  const add = (raw: string, from: string) => {
    const name = normalizeName(raw);
    const k = employeeKey(name);
    if (!name || existing.has(k) || found.has(k)) return;
    found.set(k, { name, from });
  };
  for (const w of await settings.getWageProfile(siteId)) add(w.name, "Saved rates");
  const def = await settings.defaultSiteId();
  const sites = await settings.getSites();
  const site = sites.find((s) => s.id === siteId);
  const recent = (await store.listTimesheets()).filter((t) => !t.deletedAt && (t.siteId ?? def) === siteId).slice(0, 12);
  for (const t of recent) {
    const row = await store.getTimesheet(t.id).catch(() => null);
    if (!row || !site) continue;
    try {
      const doc = rowToDoc(row, { defaultSiteId: site.id, rules: site.rules });
      for (const s of doc.shifts) add(s.employee, "Timesheets");
      for (const e of doc.employees) add(e.name, "Timesheets");
    } catch { /* unreadable row */ }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch((e) => (e instanceof NameConflict ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e)));
};

async function siteOr404(req: Request, res: Response) {
  const site = await settings.getSite(String(req.params.siteId));
  if (!site) { res.status(404).json({ error: "Location not found." }); return null; }
  return site;
}

/** Admin endpoints (behind the admin session). */
export function registerEmployeeRoutes(app: Express) {
  app.get("/api/sites/:siteId/employees", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const user = res.locals.user as UserRecord | undefined;
    const full = !!user && (await hasPermission(user, "employees.manage"));
    // Someone who may add or rename people is looking. After a restart, read the names on the
    // timesheets now, in the background, so that saving is quick.
    if (full && !known?.looked.has(site.id)) void sheetNames(site.id).catch(() => undefined);
    res.json((await listEmployees(site.id)).map((e) => view(e, full)).sort((a, b) => a.name.localeCompare(b.name)));
  }));
  // A person's answer to "is this the same person?" (these routes are only for people who manage employees).
  const samePerson = (req: Request) => req.body?.samePerson === true;
  const CONFIRMED = "confirmed as the same person with pay history under this name";
  // Employee changes go to Settings → Activity: who added, changed or removed whom,
  // and when a PIN was set or cleared (never the PIN itself).
  app.post("/api/sites/:siteId/employees", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const e = await createEmployee(site.id, req.body, { samePerson: samePerson(req) });
    audit({ ...actorOf(req, res), action: "employee.create", target: `employee:${e.id}`, detail: `${e.name} at ${site.name}${e.pinHash ? ", with a PIN" : ""}${samePerson(req) ? `, ${CONFIRMED}` : ""}` });
    res.json(view(e, true));
  }));
  app.put("/api/sites/:siteId/employees/:id", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const id = String(req.params.id);
    const before = (await listEmployees(site.id)).find((x) => x.id === id);
    const e = await updateEmployee(site.id, id, req.body, { samePerson: samePerson(req) });
    const changed = Object.keys(req.body ?? {}).filter((k) => k !== "pin" && k !== "samePerson");
    const pin = req.body && "pin" in req.body ? (req.body.pin ? "PIN changed" : "PIN cleared") : "";
    const renamed = before && before.name !== e.name ? `renamed from ${before.name}${employeeKey(before.name) === employeeKey(e.name) ? "" : " (pay records moved to the new name)"}` : "";
    audit({ ...actorOf(req, res), action: pin ? "employee.pin" : "employee.update", target: `employee:${e.id}`, detail: [e.name, renamed, renamed && samePerson(req) ? CONFIRMED : "", pin, changed.length ? `fields: ${changed.slice(0, 8).join(", ")}` : ""].filter(Boolean).join(", ") });
    res.json(view(e, true));
  }));
  app.delete("/api/sites/:siteId/employees/:id", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const id = String(req.params.id);
    const before = (await listEmployees(site.id)).find((x) => x.id === id);
    // Clocked in? Don't leave an open shift behind: refuse, unless the caller
    // asked to clock them out now (the remove dialog says so first).
    let clockedOut: string | null = null;
    if (before) {
      const { openShift, recordPunch } = await import("./punches");
      const open = await openShift(site.id, id);
      if (open) {
        if (req.query.clockOut !== "1") {
          return res.status(409).json({ error: `${before.name} is clocked in. Clock them out before removing them.`, code: "clocked_in" });
        }
        const r = await recordPunch({
          id: `adm_${randomUUID().replace(/-/g, "")}`, site, employee: before, type: "out", at: new Date().toISOString(), source: "admin", deviceId: null,
          note: "Clocked out when removed from the employee list.", audience: "admin",
        });
        clockedOut = r.punch.at;
      }
    }
    const ok = await deleteEmployee(site.id, id);
    if (ok) audit({ ...actorOf(req, res), action: "employee.delete", target: `employee:${id}`, detail: `${before?.name ?? id} at ${site.name}${clockedOut ? ` (clocked out at ${clockedOut})` : ""}` });
    res.json({ ok, clockedOut });
  }));
  // Owners: show the location's PINs after re-entering their password. Every
  // look-up is written to Settings → Activity.
  app.post("/api/sites/:siteId/employee-pins/reveal", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const user = res.locals.user as UserRecord | undefined;
    if (!user || user.role !== "owner") return res.status(403).json({ error: "Only an owner can see employee PINs." });
    const { password, employeeId } = z.object({ password: z.string().max(200).default(""), employeeId: z.string().max(64).optional() }).parse(req.body ?? {});
    if (!password) return res.status(400).json({ error: "Enter your password to see PINs.", needPassword: true });
    const ip = req.ip ?? "unknown";
    const acct = passwordKey({ userId: user.id });
    const blocked = loginThrottle(ip, res) ?? loginThrottle(acct, res);
    if (blocked) return res.status(429).json({ error: blocked });
    const fresh = await getUser(user.id, { fresh: true });
    const ok = !!fresh && fresh.role === "owner" && (await verifyHash(password, fresh.passwordHash));
    recordLogin(ip, ok);
    recordLogin(acct, ok);
    if (!ok) return res.status(400).json({ error: "Your password is incorrect.", needPassword: true });
    const list = (await listEmployees(site.id)).filter((e) => !employeeId || e.id === employeeId);
    if (employeeId && !list.length) return res.status(404).json({ error: "Employee not found." });
    const pins = list.map((e) => ({ id: e.id, name: e.name, pin: e.pinHash ? decryptPin(e.pinEnc, site.id, e.id) : null, hasPin: !!e.pinHash }));
    audit({
      ...actorOf(req, res), action: "employee.pins-viewed", target: `site:${site.id}`,
      detail: employeeId ? `PIN of ${list[0].name}` : `${pins.filter((p) => p.pin).length} PIN(s) at ${site.name}`,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ pins });
  }));
  // A 4-digit PIN for every active employee without one, shown once in the reply (the same as
  // typing one in each person's edit form). Skips easy guesses like 1234 or 1111.
  // One run per location at a time: a double press (or two admins) used to hand out two
  // sets of PINs for the same people, and only the second set worked at the time clock.
  app.post("/api/sites/:siteId/employee-pins/generate", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const { out, skipped } = await withGenerateLock(site.id, async () => {
      const todo = (await listEmployees(site.id)).filter((e) => e.active && !e.pinHash);
      const out: { id: string; name: string; pin: string }[] = [];
      let skipped = 0;
      for (const e of todo) {
        let done = false;
        for (let tries = 0; tries < 40 && !done; tries++) {
          const pin = String(randomInt(0, 10_000)).padStart(4, "0");
          if (weakPin(pin)) continue;
          try {
            // Re-checked inside the directory lock: someone may have set a PIN by hand meanwhile.
            if (await setPinIfNone(site.id, e.id, pin)) out.push({ id: e.id, name: e.name, pin });
            done = true;
          } catch (err: any) { if (err?.status !== 409) throw err; }
        }
        if (!done) skipped++;
      }
      return { out, skipped };
    });
    if (out.length) audit({ ...actorOf(req, res), action: "employee.pins-generated", target: `site:${site.id}`, detail: `${out.length} PIN(s) at ${site.name}` });
    res.setHeader("Cache-Control", "no-store");
    res.json({ pins: out, skipped });
  }));
  app.get("/api/sites/:siteId/employee-suggestions", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    res.json(await nameSuggestions(site.id));
  }));
  app.post("/api/sites/:siteId/employees/import", h(async (req, res) => {
    const site = await siteOr404(req, res); if (!site) return;
    const list = z.array(z.string().trim().min(1).max(500)).max(500);
    const body = z.object({
      names: list.min(1), samePerson: list.default([]),
      /** The new timesheet these names come from: being on that draft isn't earlier pay history. */
      timesheetId: z.string().max(64).optional(),
    }).parse(req.body);
    const same = new Set(body.samePerson.map(employeeKey));
    const history = await payHistory(site.id, (await sheetNames(site.id)).filter((s) => s.final || s.id !== body.timesheetId));
    // Everyone asked for ends up in one of these, so nobody is left out without a word.
    const created: EmployeeView[] = [];
    const needsDecision: { name: string; from: string }[] = [];
    const skipped: { name: string; message: string }[] = [];
    const confirmed: string[] = [];
    for (const name of body.names) {
      if (normalizeName(name).length > 80) { skipped.push({ name, message: "This name is longer than 80 characters." }); continue; }
      const samePerson = same.has(employeeKey(name));
      const from = history.get(employeeKey(name)) ?? "";
      try {
        created.push(view(await createEmployee(site.id, { name }, { samePerson, history })));
        if (samePerson && from) confirmed.push(name);
      } catch (e: any) {
        if (e instanceof NameConflict && e.code === "pay_history") needsDecision.push({ name, from });
        else {
          if (e?.status !== 409) console.error("[employees] couldn't import a name:", e);
          skipped.push({ name, message: e?.status === 409 ? e.message : `${name} couldn't be added. Try again.` });
        }
      }
    }
    if (created.length) audit({ ...actorOf(req, res), action: "employee.create", target: `site:${site.id}`, detail: `${created.length} added from a timesheet at ${site.name}${confirmed.length ? `; ${CONFIRMED}: ${confirmed.join(", ")}` : ""}` });
    res.json({ created, needsDecision, skipped });
  }));
}

/** PINs anyone would try first: all one digit, or a straight run up or down. */
export function weakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const d = [...pin].map(Number);
  const step = d[1] - d[0];
  return Math.abs(step) === 1 && d.every((x, i) => i === 0 || x - d[i - 1] === step);
}
