// Time-clock kiosk: paired devices, the device-token API under /api/kiosk/*,
// PIN brute-force protection, and the optional KIOSK_HOST restriction.
//
// The kiosk API never uses the admin session. Every request carries the device
// token (header X-Kiosk-Token), which is scoped to one location and can only
// read names and clock status, and record punches. Nothing about pay.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Site } from "@shared/schema";
import { todayISO } from "@shared/dates";
import { PUNCH_TYPES, type Punch, type PunchMeta, allowedActions, clockState, localRange } from "@shared/punches";
import { type KioskDeviceOptions, DEVICE_LOGIN_MODES, IDLE_MAX, IDLE_MIN, breakDue, checkAction, daySummary, matchStation, normalizeDeviceOptions, notesFor, weakPinReason } from "@shared/kiosk";
import { getSiteConfig, listNotes } from "./kioskConfig";
import { decodePhoto, deletePhoto, savePhoto } from "./kioskPhotos";
import { checkFaceJpeg, loadFaceModel, setFaceWorkerAlert } from "./faceCheck";
import { matchFace, recordFaceAlert, requiredTemplates } from "./faceData";
import { holdQueuedPunch, isHeld, registerKioskDeviceFeatureRoutes } from "./kioskFeatures";
import { getAuthSecret } from "./config";
import { db } from "./db";
import type { DataStore } from "./db/types";
import * as settings from "./settings";
import { type StoredEmployee, PIN_RE, findByPin, getEmployee, listEmployees, pinInUse, registerEmployeeRoutes } from "./employees";
import { PUNCH_ID_RE, PunchError, punchStateProblem, recordPunch, registerPunchRoutes } from "./punches";
import { registerLiveRoutes } from "./live";
import { hashPassword, verifyHash } from "./passwords";
import { audit } from "./audit";

// ── Devices ───────────────────────────────────────────────────────────────────
export interface KioskDevice {
  id: string;
  siteId: string;
  name: string;
  tokenHash: string;
  pairCodeHash: string | null;
  pairCodeExpiresAt: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  /** Per-device kiosk options (photo, sign-in, idle timeout, stations). Missing on older devices. */
  options?: Partial<KioskDeviceOptions>;
}
const DEVICES_KEY = "kiosk_devices";
const PAIR_CODE_MS = 15 * 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const eqHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

let devCache: { store: DataStore; list: KioskDevice[]; at: number } | null = null;
export function invalidateDeviceCache() { devCache = null; }
async function loadDevices(): Promise<KioskDevice[]> {
  const store = await db();
  if (devCache && devCache.store === store && Date.now() - devCache.at < 30_000) return devCache.list;
  let list: KioskDevice[] = [];
  try { list = JSON.parse((await store.getSetting(DEVICES_KEY)) ?? "[]"); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  devCache = { store, list, at: Date.now() };
  return list;
}
async function saveDevices(list: KioskDevice[]) {
  const store = await db();
  await store.setSetting(DEVICES_KEY, JSON.stringify(list));
  devCache = { store, list, at: Date.now() };
}
let devLock: Promise<unknown> = Promise.resolve();
function withDevLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = devLock.catch(() => undefined).then(fn);
  devLock = next.catch(() => undefined);
  return next;
}

const newToken = () => `kd_${randomBytes(32).toString("base64url")}`;
function newPairCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const chars = [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}
const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

export const deviceView = (d: KioskDevice) => ({
  id: d.id, siteId: d.siteId, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt,
  pairCodeExpiresAt: d.pairCodeHash && d.pairCodeExpiresAt && Date.parse(d.pairCodeExpiresAt) > Date.now() ? d.pairCodeExpiresAt : null,
  options: normalizeDeviceOptions(d.options),
});

/** Change a device's kiosk options. Returns the updated device, or null when it doesn't exist at that location. */
export async function setDeviceOptions(siteId: string, id: string, patch: Partial<KioskDeviceOptions>): Promise<KioskDevice | null> {
  return withDevLock(async () => {
    const list = await loadDevices();
    const cur = list.find((d) => d.id === id && d.siteId === siteId);
    if (!cur) return null;
    const next = { ...cur, options: normalizeDeviceOptions({ ...normalizeDeviceOptions(cur.options), ...patch }) };
    await saveDevices(list.map((d) => (d.id === id ? next : d)));
    return next;
  });
}

export async function createDevice(siteId: string, name: string) {
  return withDevLock(async () => {
    const token = newToken();
    const pairCode = newPairCode();
    const d: KioskDevice = {
      id: `dev_${randomUUID().replace(/-/g, "").slice(0, 12)}`, siteId, name, tokenHash: sha(token), pairCodeHash: sha(normCode(pairCode)),
      pairCodeExpiresAt: new Date(Date.now() + PAIR_CODE_MS).toISOString(), createdAt: new Date().toISOString(), lastSeenAt: null,
      // New devices take a photo with each punch, so the face check is on from the start.
      // Older devices without saved options keep the old default (off).
      options: { photo: true },
    };
    await saveDevices([...(await loadDevices()), d]);
    return { device: d, token, pairCode };
  });
}

export async function revokeDevice(id: string, siteId?: string): Promise<boolean> {
  return withDevLock(async () => {
    const list = await loadDevices();
    const next = list.filter((d) => !(d.id === id && (!siteId || d.siteId === siteId)));
    if (next.length === list.length) return false;
    await saveDevices(next);
    pinFails.delete(id);
    return true;
  });
}

/** Exchange a short pairing code for a fresh device token (the code then stops working). */
async function pairWithCode(code: string): Promise<{ device: KioskDevice; token: string } | null> {
  return withDevLock(async () => {
    const list = await loadDevices();
    const h = sha(normCode(code));
    const d = list.find((x) => x.pairCodeHash && eqHex(x.pairCodeHash, h) && x.pairCodeExpiresAt && Date.parse(x.pairCodeExpiresAt) > Date.now());
    if (!d) return null;
    const token = newToken();
    const next = { ...d, tokenHash: sha(token), pairCodeHash: null, pairCodeExpiresAt: null, lastSeenAt: new Date().toISOString() };
    await saveDevices(list.map((x) => (x.id === d.id ? next : x)));
    return { device: next, token };
  });
}

const SEEN_PERSIST_MS = 10 * 60_000;
async function deviceForToken(token: string | undefined): Promise<KioskDevice | null> {
  if (!token || token.length < 20 || token.length > 200) return null;
  const h = sha(token);
  const d = (await loadDevices()).find((x) => eqHex(x.tokenHash, h));
  if (!d) return null;
  // First use of the token retires the pairing code; otherwise record "last seen" now and then.
  const stale = !d.lastSeenAt || Date.now() - Date.parse(d.lastSeenAt) > SEEN_PERSIST_MS;
  if (d.pairCodeHash || stale) {
    void withDevLock(async () => {
      const list = await loadDevices();
      await saveDevices(list.map((x) => (x.id === d.id ? { ...x, pairCodeHash: null, pairCodeExpiresAt: null, lastSeenAt: new Date().toISOString() } : x)));
    }).catch(() => undefined);
  }
  return d;
}

// ── PIN brute-force protection (per device, in memory) ────────────────────────
export const PIN_MAX_FAILS = 5;
const LOCK_BASE_MS = () => Number(process.env.KIOSK_LOCK_MS) || 60_000;
const LOCK_MAX_MS = 15 * 60_000;
const pinFails = new Map<string, { n: number; lockedUntil: number; locks: number; last: number }>();

function pinLockedFor(deviceId: string): number {
  const f = pinFails.get(deviceId);
  if (!f) return 0;
  return Math.max(0, f.lockedUntil - Date.now());
}
/** Wrong PINs left before this device locks (for the "2 tries left" warning). */
function pinTriesLeft(deviceId: string): number {
  return PIN_MAX_FAILS - (pinFails.get(deviceId)?.n ?? 0);
}
function recordPin(deviceId: string, ok: boolean) {
  if (ok) { pinFails.delete(deviceId); return; }
  const now = Date.now();
  let f = pinFails.get(deviceId);
  if (!f || now - f.last > 30 * 60_000) f = { n: 0, lockedUntil: 0, locks: 0, last: now };
  f.n++;
  f.last = now;
  if (f.n >= PIN_MAX_FAILS) {
    f.lockedUntil = now + Math.min(LOCK_MAX_MS, LOCK_BASE_MS() * 2 ** f.locks);
    f.locks++;
    f.n = 0;
  }
  pinFails.set(deviceId, f);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, f] of pinFails) if (now - f.last > 60 * 60_000) pinFails.delete(k);
}, 10 * 60_000).unref();

// ── Manager PIN (per location) ───────────────────────────────────────────────
// Guards the kiosk's own settings: opening device settings, unpairing, and
// leaving full screen. Stored as a scrypt hash in the settings table.
export const MANAGER_PIN_RE = /^\d{4,8}$/;
const managerKey = (siteId: string) => `kiosk_manager_pin:${siteId}`;

export async function managerPinSet(siteId: string): Promise<boolean> {
  return !!(await (await db()).getSetting(managerKey(siteId)));
}
export async function setManagerPin(siteId: string, pin: string | null) {
  const store = await db();
  if (pin) await store.setSetting(managerKey(siteId), await hashPassword(`kiosk-manager:${pin}`));
  else await store.deleteSetting(managerKey(siteId));
}
async function checkManagerPin(siteId: string, pin: string): Promise<boolean> {
  const stored = await (await db()).getSetting(managerKey(siteId));
  return !!stored && MANAGER_PIN_RE.test(pin) && (await verifyHash(`kiosk-manager:${pin}`, stored));
}

// ── Short-lived "this person entered their PIN" ticket ───────────────────────
const TICKET_MS = 2 * 60_000;
const signTicket = (payload: string) => createHmac("sha256", getAuthSecret()).update(`kiosk-ticket:${payload}`).digest("base64url");
function issueTicket(deviceId: string, employeeId: string) {
  const payload = Buffer.from(JSON.stringify({ d: deviceId, e: employeeId, exp: Date.now() + TICKET_MS })).toString("base64url");
  return `${payload}.${signTicket(payload)}`;
}
function readTicket(ticket: string, deviceId: string): string | null {
  const [payload, sig] = ticket.split(".");
  if (!payload || !sig) return null;
  const a = Buffer.from(sig), b = Buffer.from(signTicket(payload));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (d.d !== deviceId || typeof d.exp !== "number" || d.exp < Date.now()) return null;
    return String(d.e);
  } catch { return null; }
}

/** The employee a ticket claims to be for (unverified: used only to order requests). */
function ticketEmployee(ticket: string | undefined): string | null {
  if (!ticket) return null;
  try {
    const d = JSON.parse(Buffer.from(ticket.split(".")[0] ?? "", "base64url").toString("utf8"));
    return typeof d?.e === "string" && d.e.length <= 64 ? d.e : null;
  } catch { return null; }
}

// ── Per-employee arrival order ───────────────────────────────────────────────
const arrivals = new Map<string, Promise<void>>();
/**
 * Join the queue for `key` right now (synchronously) and get a promise that
 * resolves when it is this caller's turn. Call done() when finished.
 */
export function acquireArrival(key: string): { ready: Promise<void>; done: () => void } {
  const prev = arrivals.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => { done = r; });
  const tail = prev.then(() => mine);
  arrivals.set(key, tail);
  tail.then(() => { if (arrivals.get(key) === tail) arrivals.delete(key); });
  // Never hold a queue forever if something hangs.
  const timer = setTimeout(() => done(), 30_000);
  timer.unref?.();
  return { ready: prev, done: () => { clearTimeout(timer); done(); } };
}

/** Tests: whether a punch for `key` is queued or being handled. */
export const arrivalPending = (key: string) => arrivals.has(key);

// ── Kiosk API ─────────────────────────────────────────────────────────────────
type Handler = (req: Request, res: Response) => Promise<unknown>;
export const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch((err) => {
    if (err instanceof PunchError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  });
};

export interface Ctx { device: KioskDevice; site: Site }
export const ctx =(res: Response) => res.locals.kiosk as Ctx;

/** Clock-in is allowed only where the location uses the kiosk. */
export const kioskEnabled = (site: Site) => site.timeSource === "kiosk" || site.timeSource === "both";

const pairThrottle = new Map<string, { n: number; until: number }>();

/** An employee's clock state now, today's hours and breaks, and whether a break is due. */
export async function employeeClock(site: Site, employeeId: string, now = Date.now()) {
  const from = new Date(now - 3 * 86_400_000).toISOString();
  const punches = await (await db()).listPunches({ siteId: site.id, employeeId, from, to: new Date(now + 3 * 60_000).toISOString() });
  const st = clockState(punches, now);
  const today = localRange(todayISO(site.rules.timezone), todayISO(site.rules.timezone), site.rules.timezone);
  const day = daySummary(punches, Date.parse(today.from), Date.parse(today.to), now);
  const rule = (await getSiteConfig(site.id)).breakReminderHours;
  const bd = breakDue(punches, rule, now);
  const station = st.shiftStart ? (punches.find((p) => p.type === "in" && p.at === st.shiftStart)?.meta?.station ?? null) : null;
  return {
    ...st, todayMinutes: day.workedMinutes, breakMinutes: day.breakMinutes, breaks: day.breaks, station,
    breakDue: bd.due, minutesWithoutBreak: bd.minutesWithoutBreak, breakReminderHours: rule,
  };
}
type Clock = Awaited<ReturnType<typeof employeeClock>>;
/** What the kiosk shows about a person's day (no pay information). */
export const clockView = (st: Clock) => ({
  status: st.status, since: st.since, shiftStart: st.shiftStart, todayMinutes: st.todayMinutes, breakMinutes: st.breakMinutes, breaks: st.breaks,
  station: st.station, breakDue: st.breakDue, minutesWithoutBreak: st.minutesWithoutBreak,
});

function lockedResponse(res: Response, ms: number) {
  const secs = Math.ceil(ms / 1000);
  res.setHeader("Retry-After", String(secs));
  return res.status(429).json({ error: `Too many wrong PINs. Try again in ${secs < 90 ? `${secs} seconds` : `${Math.ceil(secs / 60)} minutes`}.`, code: "locked", retryAfter: secs });
}

/**
 * One PIN attempt on a device: the employee, or null for a wrong PIN, which counts
 * toward the lock. While the device is locked the PIN isn't looked at ("locked").
 */
async function tryPin(device: KioskDevice, site: Site, pin: string | undefined, employeeId: string | undefined): Promise<StoredEmployee | "locked" | null> {
  if (pinLockedFor(device.id)) return "locked";
  const e = PIN_RE.test(pin ?? "") ? await findByPin(site.id, pin!, employeeId || undefined) : null;
  recordPin(device.id, !!e);
  return e;
}

/** Check a PIN (or a ticket from /identify) and return the employee. Sends the error response itself. */
export async function authenticateEmployee(req: Request, res: Response, body: { pin?: string; employeeId?: string; ticket?: string }): Promise<StoredEmployee | null> {
  const { device, site } = ctx(res);
  if (body.ticket) {
    const id = readTicket(body.ticket, device.id);
    const e = id ? await getEmployee(site.id, id) : undefined;
    if (e && e.active) return e;
    if (!body.pin) { res.status(401).json({ error: "That took too long. Enter your PIN again.", code: "ticket" }); return null; }
  }
  return withPinAttempt(device.id, async () => {
    const e = await tryPin(device, site, body.pin, body.employeeId);
    if (e && e !== "locked") return e;
    const locked = pinLockedFor(device.id);
    if (locked) { lockedResponse(res, locked); return null; }
    const left = pinTriesLeft(device.id);
    res.status(403).json({ error: left <= 2 ? `That PIN didn't match. ${left} ${left === 1 ? "try" : "tries"} left before this clock locks for a while.` : "That PIN didn't match. Try again.", code: "pin", triesLeft: left });
    return null;
  });
}

/** Who a queued punch says it's from, when its PIN didn't prove it, and why it wasn't proven. */
async function claimedPerson(site: Site, employeeId: string | undefined, tapped: string | null | undefined): Promise<{ id: string; name: string; why: string }> {
  const e = employeeId ? await getEmployee(site.id, employeeId) : undefined;
  if (e) return { id: e.id, name: e.name, why: e.active ? "Wrong PIN, so check it was them." : "This person isn't active here, so the PIN can't be checked." };
  // Removed from the employee list since: their punches still have the name.
  const past = employeeId ? await (await db()).listPunches({ siteId: site.id, employeeId, from: new Date(Date.now() - 60 * 86_400_000).toISOString() }) : [];
  return { id: employeeId ?? "", name: past[past.length - 1]?.employeeName || tapped?.trim() || "Unknown person", why: "This person isn't in the employee list, so the PIN can't be checked." };
}

/**
 * PIN attempts for one lockout key are checked one at a time: the lock is
 * checked, the PIN verified and the result recorded before the next attempt
 * starts. Parallel guesses therefore can't slip past the lockout, and once the
 * lock trips even the right PIN waits until it expires.
 */
async function withPinAttempt<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const turn = acquireArrival(`attempt:${lockKey}`);
  try {
    await turn.ready;
    return await fn();
  } finally {
    turn.done();
  }
}

/** Device-token endpoints. Register before the admin auth middleware. */
export function registerKioskRoutes(app: Express) {
  // Load the face detector in the background so the first photo punch isn't slow.
  if (process.env.NODE_ENV === "production") void loadFaceModel().catch(() => undefined);
  // A face check that keeps stopping is shown in Settings → Activity, not only in the server log.
  setFaceWorkerAlert((detail) => audit({ userId: null, userName: "System", ip: "", action: "face.check-failing", target: "face check", detail }));
  // Pairing with a short code: the only kiosk call without a device token.
  app.post("/api/kiosk/pair", h(async (req, res) => {
    const ip = req.ip ?? "unknown";
    const t = pairThrottle.get(ip);
    if (t && t.until > Date.now() && t.n >= 10) return res.status(429).json({ error: "Too many attempts. Wait a few minutes and try again.", code: "locked" });
    const { code } = z.object({ code: z.string().trim().min(4).max(20) }).parse(req.body);
    const r = await pairWithCode(code);
    if (!r) {
      const cur = pairThrottle.get(ip);
      pairThrottle.set(ip, !cur || cur.until < Date.now() ? { n: 1, until: Date.now() + 15 * 60_000 } : { n: cur.n + 1, until: cur.until });
      return res.status(403).json({ error: "That pairing code isn't valid or has expired. Create a new one in Settings → Locations → Time clock.", code: "pair" });
    }
    pairThrottle.delete(ip);
    const site = await settings.getSite(r.device.siteId);
    res.json({ token: r.token, device: { id: r.device.id, name: r.device.name }, site: site ? { id: site.id, name: site.name } : null });
  }));

  // Everything else needs a valid device token.
  app.use("/api/kiosk", (req: Request, res: Response, next: NextFunction) => {
    (async () => {
      const device = await deviceForToken(req.header("x-kiosk-token") ?? undefined);
      if (!device) return res.status(401).json({ error: "This device isn't paired, or it was removed. Pair it again from the admin app.", code: "device" });
      const site = await settings.getSite(device.siteId);
      if (!site) return res.status(401).json({ error: "This device's location no longer exists.", code: "device" });
      res.locals.kiosk = { device, site } satisfies Ctx;
      next();
    })().catch(next);
  });

  app.get("/api/kiosk/state", h(async (_req, res) => {
    const { device, site } = ctx(res);
    const now = Date.now();
    const employees = (await listEmployees(site.id)).filter((e) => e.active && e.pinHash);
    const from = new Date(now - 2 * 86_400_000).toISOString();
    const punches = kioskEnabled(site) ? await (await db()).listPunches({ siteId: site.id, from }) : [];
    const byEmp = new Map<string, Punch[]>();
    for (const p of punches) { if (!byEmp.has(p.employeeId)) byEmp.set(p.employeeId, []); byEmp.get(p.employeeId)!.push(p); }
    const options = normalizeDeviceOptions(device.options);
    const config = await getSiteConfig(site.id);
    res.json({
      device: { id: device.id, name: device.name },
      site: {
        id: site.id, name: site.name, color: site.color, timezone: site.rules.timezone, enabled: kioskEnabled(site), managerPinSet: await managerPinSet(site.id),
        loginMode: options.loginMode === "site" ? site.kioskLoginMode : options.loginMode,
      },
      options: { photo: options.photo, idleSeconds: options.idleSeconds, stations: options.stations ? config.stations : [], breakReminderHours: config.breakReminderHours },
      serverTime: new Date(now).toISOString(),
      // Seconds until wrong-PIN lock ends, so a reloaded kiosk keeps showing the countdown.
      pinLockSeconds: Math.ceil(pinLockedFor(device.id) / 1000),
      employees: employees.map((e) => {
        const st = clockState(byEmp.get(e.id) ?? [], now);
        return { id: e.id, name: e.name, role: e.role, status: st.status, since: st.since, ...(requiredTemplates(site.id, e.id) ? { facePhoto: true } : {}) };
      }).sort((a, b) => a.name.localeCompare(b.name)),
    });
  }));

  // Manager PIN: unlock the device settings (and full-screen exit) on this kiosk.
  // Shares the device's wrong-PIN lockout so it can't be guessed.
  const managerGate = async (req: Request, res: Response): Promise<boolean> => {
    const { device, site } = ctx(res);
    const lockKey = `mgr:${device.id}`;
    const { pin } = z.object({ pin: z.string().max(12).default("") }).parse(req.body ?? {});
    // One attempt at a time per device (see withPinAttempt), so the lockout can't be raced.
    return withPinAttempt(lockKey, async () => {
      const locked = pinLockedFor(lockKey);
      if (locked) { lockedResponse(res, locked); return false; }
      if (!(await managerPinSet(site.id))) {
        res.status(409).json({ error: "No manager PIN is set for this location. Set one in the admin app: Settings → Locations → Time clock.", code: "no_manager_pin" });
        return false;
      }
      const ok = await checkManagerPin(site.id, pin);
      recordPin(lockKey, ok);
      if (!ok) {
        const nowLocked = pinLockedFor(lockKey);
        if (nowLocked) lockedResponse(res, nowLocked);
        else res.status(403).json({ error: "That manager PIN isn't right.", code: "pin" });
        return false;
      }
      return true;
    });
  };
  app.post("/api/kiosk/manager-unlock", h(async (req, res) => {
    if (await managerGate(req, res)) res.json({ ok: true });
  }));
  // Unpairing from the kiosk revokes the device on the server too.
  app.post("/api/kiosk/unpair", h(async (req, res) => {
    if (!(await managerGate(req, res))) return;
    const { device, site } = ctx(res);
    await revokeDevice(device.id, site.id);
    res.json({ ok: true });
  }));

  app.post("/api/kiosk/identify", h(async (req, res) => {
    const { site, device } = ctx(res);
    if (!kioskEnabled(site)) return res.status(403).json({ error: "The time clock is turned off for this location.", code: "disabled" });
    const body = z.object({ pin: z.string().max(12), employeeId: z.string().max(64).optional() }).parse(req.body);
    const e = await authenticateEmployee(req, res, body);
    if (!e) return;
    const st = await employeeClock(site, e.id);
    res.json({
      employee: { id: e.id, name: e.name, role: e.role }, ...clockView(st), actions: allowedActions(st.status), ticket: issueTicket(device.id, e.id),
      // Face match on for them: the kiosk takes a photo even when this device's photos are off.
      ...(requiredTemplates(site.id, e.id) ? { facePhoto: true } : {}),
    });
  }));

  app.post("/api/kiosk/punch", h(async (req, res) => {
    const { site, device } = ctx(res);
    // A punch from the tablet's offline queue carries `at`, the time of the tap; a live
    // punch never does (it's stamped here), so this doesn't depend on the tablet's clock.
    // Tablet pages delete a queued punch the server refuses, so one that can't be
    // accepted is kept as a request for a manager (hold, below) and answered 200.
    const queued = !!req.body?.at;
    if (!queued && !kioskEnabled(site)) return res.status(403).json({ error: "The time clock is turned off for this location.", code: "disabled" });
    // An unusable station or photo mustn't cost a queued punch.
    const extra = (max: number) => { const s = z.string().max(max).nullish(); return queued ? s.catch(null) : s; };
    const body = z.object({
      id: z.string().regex(PUNCH_ID_RE, "Invalid punch id."),
      type: z.enum(PUNCH_TYPES),
      ticket: z.string().max(600).optional(),
      pin: z.string().max(12).optional(),
      employeeId: z.string().max(64).optional(),
      at: z.string().max(40).optional(),
      station: extra(80),
      /** JPEG data URL from the front camera, or null when the camera was unavailable. */
      photo: extra(300_000),
      /** The name that was tapped, on a queued punch (only used when the person can't be found). */
      name: extra(80),
    }).parse(req.body);

    // Punches for one employee are handled strictly in the order they arrive, from
    // here (before the PIN check, which takes time) to the insert. Otherwise two
    // devices punching the same person a moment apart could be checked out of order.
    // The lock is taken synchronously, before any await, so arrival order is kept.
    const claimed = body.employeeId || ticketEmployee(body.ticket);
    const release = claimed ? acquireArrival(`${site.id}|${claimed}`) : null;
    try {
      await release?.ready;
      return await punchLocked();
    } finally {
      release?.done();
    }

    async function punchLocked() {
    // A replay of a punch this device already sent: answer the same way, without asking for the PIN again.
    const prior = await (await db()).getPunch(body.id);
    if (prior && prior.deviceId === device.id && prior.siteId === site.id) {
      const st = await employeeClock(site, prior.employeeId);
      return res.json({ punch: { id: prior.id, type: prior.type, at: prior.at }, employee: { id: prior.employeeId, name: prior.employeeName }, ...clockView(st), duplicate: true, notes: [] });
    }

    // Already dealt with, before the PIN is looked at (a repeat isn't another guess):
    // waiting for a manager, or saved before this tablet was set up again.
    if (queued && prior?.siteId === site.id) return res.json({ duplicate: true });
    if (queued && (await isHeld(site.id, body.id))) return res.json({ held: true });

    const now = Date.now();
    let at = now;
    const problems: string[] = [];
    /** Keep this queued punch for a manager. The answer never says why, or whether the PIN was right. */
    const hold = async (who: { id: string; name: string }, why: string, unverified = false) => {
      await holdQueuedPunch(site.id, device.id, req.ip ?? "", { id: body.id, type: body.type, at: new Date(at).toISOString(), employeeId: who.id, employeeName: who.name, refused: why, unverified });
      return res.json({ held: true });
    };
    if (body.at) {
      if (!kioskEnabled(site)) problems.push("The time clock was turned off for this location.");
      const t = Date.parse(body.at);
      if (!Number.isFinite(t)) problems.push("The tablet's time can't be read, so this is when it arrived.");
      else if (t > now + 2 * 60_000) problems.push("The tablet's clock was ahead, so check the time.");
      else if (t < now - 24 * 3600_000) problems.push("It was more than 24 hours old when it arrived.");
      if (Number.isFinite(t)) at = t > now && t <= now + 2 * 60_000 ? now : t;
    }

    let e: StoredEmployee | null;
    if (queued) {
      const who = await withPinAttempt(device.id, () => tryPin(device, site, body.pin, body.employeeId));
      if (who === "locked") return lockedResponse(res, Math.max(1000, pinLockedFor(device.id)));
      if (!who) {
        const claim = await claimedPerson(site, body.employeeId, body.name);
        return hold(claim, [claim.why, ...problems].join(" "), true);
      }
      if (problems.length) return hold(who, problems.join(" "));
      e = who;
    } else {
      e = await authenticateEmployee(req, res, body);
      if (!e) return;
    }
    const person = e;
    // A queued punch that doesn't fit is explained to a manager, not to the person at the tablet.
    const audience = queued ? "admin" as const : "kiosk" as const;
    // A live punch is stamped now, in arrival order (the PIN check may have taken a moment).
    if (!body.at) at = Math.max(at, Date.now());

    // Extras chosen per device / location: a station at clock-in, and a photo.
    const options = normalizeDeviceOptions(device.options);
    const meta: PunchMeta = {};
    if (body.type === "in" && options.stations && body.station) {
      const station = matchStation((await getSiteConfig(site.id)).stations, body.station);
      if (station) meta.station = station;
    }
    // Photos on: a live punch must come with a photo that shows a face. The
    // server checks the face (server/faceCheck.ts), so it's the same on every
    // device. A punch queued while offline is still accepted, so a punch saved on
    // the tablet is never lost, but it's flagged for a manager: face "missing"
    // when it has no photo (Live: "No photo") or its photo shows no face ("No
    // face"), and "unchecked" when the check couldn't run ("Not checked"). The
    // server decides what counts as offline: only an `at` more than 2 minutes
    // old. A fresher `at` is treated as live, so sending one can't skip the check.
    const queuedOffline = !!body.at && at < now - 2 * 60_000;
    /** Refuse over the photo. A queued punch less than 2 minutes old gets the same answer, but is kept for a manager first. */
    const refusePhoto = async (why: string, answer: { error: string; code: "photo"; reason?: string }) => {
      if (!queued) return res.status(422).json(answer);
      await holdQueuedPunch(site.id, device.id, req.ip ?? "", { id: body.id, type: body.type, at: new Date(at).toISOString(), employeeId: person.id, employeeName: person.name, refused: why, unverified: false });
      return res.status(422).json({ ...answer, held: true });
    };
    // Face match on for this person: a photo is needed whatever the device's photo setting.
    const templates = requiredTemplates(site.id, e.id);
    const takesPhoto = options.photo || !!templates;
    if (takesPhoto && !queuedOffline && !body.photo) {
      return refusePhoto("It came without a photo.", { error: "Face not detected. This time clock takes a photo with each punch: show your face to the camera and try again.", code: "photo" });
    }
    const photoBytes = takesPhoto && body.photo ? decodePhoto(body.photo) : null;
    if (takesPhoto && !queuedOffline && !photoBytes) {
      return refusePhoto("Its photo can't be read.", { error: "The photo didn't come through. Show your face to the camera and try again.", code: "photo" });
    }
    // Face match on for this person: the face must also be theirs (closest
    // reference photo at most 0.5 away). A live punch that doesn't match is
    // refused and shown on Live as an alert, with its photo; one queued offline
    // is kept but flagged "Face didn't match". Their punches need a photo on
    // every device, even one with photos off (the kiosk takes one for them).
    // Face data that can't be read fails closed: refused live (with an alert on
    // Live), kept but flagged "Not checked" when queued offline.
    if (templates === "unreadable") {
      if (!queuedOffline) {
        await recordFaceAlert(site.id, { employeeId: e.id, employeeName: e.name, type: body.type, at: new Date(at).toISOString(), distance: null, reason: "unreadable", deviceName: device.name }, photoBytes)
          .catch((err) => console.error(`[face] could not record a face alert: ${err?.message ?? err}`));
        return refusePhoto("Their face data can't be read, so the photo wasn't checked.", {
          error: "Face match isn't working for you right now. Ask a manager to add your punch.",
          code: "photo", reason: "unreadable",
        });
      }
      meta.face = "unchecked";
    }
    // A punch that will be refused for the wrong action (clock out when not clocked in)
    // is refused now, before the face check: that check costs about 0.3 s of CPU.
    if (takesPhoto && photoBytes) {
      const problem = await punchStateProblem({ id: body.id, site, employee: e, type: body.type, at: new Date(at).toISOString(), audience });
      if (problem) {
        if (queued) return hold(e, problem);
        const st = await employeeClock(site, e.id);
        const check = checkAction(st.status, body.type);
        return res.status(409).json({
          error: problem, code: "state", status: st.status, suggest: check.suggest ?? null, question: check.question ?? null,
          actions: allowedActions(st.status), ticket: issueTicket(device.id, e.id),
        });
      }
    }
    if (takesPhoto && photoBytes) {
      // The 10 s limit counts from when the punch arrived, so the kiosk hears back well before it gives up (15 s).
      const face = await checkFaceJpeg(photoBytes, { descriptor: Array.isArray(templates) }, now);
      if (face.ok && Array.isArray(templates)) {
        const m = matchFace(face.descriptor, templates);
        if (m.distance != null) meta.faceMatch = m.distance;
        if (!m.match) {
          if (!queuedOffline) {
            await recordFaceAlert(site.id, { employeeId: e.id, employeeName: e.name, type: body.type, at: new Date(at).toISOString(), distance: m.distance, reason: "mismatch", deviceName: device.name }, photoBytes)
              .catch((err) => console.error(`[face] could not record a face alert: ${err?.message ?? err}`));
            return refusePhoto("The face in its photo didn't match.", {
              error: "Face not recognized. Look straight at the camera and try again. If it keeps happening, ask a manager to add your punch.",
              code: "photo", reason: "mismatch",
            });
          }
          meta.face = "mismatch";
        }
      }
      if (!face.ok) {
        if (!queuedOffline) {
          const error = face.reason === "busy"
            ? "The face check is busy. Wait a moment and try again."
            : face.reason === "unavailable"
            ? "The face check isn't working on the server right now. Ask a manager to add your punch."
            : face.reason === "bad_image"
              ? "The photo didn't come through. Show your face to the camera and try again."
              : "Face not detected. Move closer to the camera and look straight at it, then try again.";
          // 503: the tablet keeps a queued punch and sends it again.
          if (face.reason === "unavailable" || face.reason === "busy") return res.status(503).json({ error, code: "photo", reason: face.reason });
          return refusePhoto(face.reason === "bad_image" ? "Its photo can't be read." : "No face was found in its photo.", { error, code: "photo", reason: face.reason });
        }
        // A punch saved offline: kept, but flagged for the manager ("unchecked" when the check couldn't run)
        meta.face = face.reason === "unavailable" || face.reason === "busy" ? "unchecked" : "missing";
      }
    }
    if (takesPhoto && !photoBytes) meta.face = "missing"; // queued offline with no photo: kept, flagged
    let photoSaved = false;
    // Photos on: every punch records whether it has one ("none" for a queued punch without one).
    if (takesPhoto) {
      photoSaved = !!photoBytes && savePhoto(site.id, body.id, photoBytes);
      meta.photo = photoSaved ? "saved" : "none";
    }

    let result: Awaited<ReturnType<typeof recordPunch>>;
    try {
      result = await recordPunch({
        id: body.id, site, employee: e, type: body.type, at: new Date(at).toISOString(), source: "kiosk", deviceId: device.id, audience, meta,
      });
    } catch (err) {
      if (photoSaved) deletePhoto(site.id, body.id);
      if (queued && err instanceof PunchError) return hold(e, err.message);
      // Wrong action for the current state: say what makes sense instead.
      if (err instanceof PunchError && err.code === "state") {
        const st = await employeeClock(site, e.id);
        const check = checkAction(st.status, body.type);
        return res.status(409).json({
          error: err.message, code: "state", status: st.status, suggest: check.suggest ?? null, question: check.question ?? null,
          actions: allowedActions(st.status), ticket: issueTicket(device.id, e.id),
        });
      }
      throw err;
    }
    const { punch, created } = result;
    const st = await employeeClock(site, e.id);
    const notes = punch.type === "in" && created
      ? notesFor(await listNotes(site.id), e.id).map((n) => ({ id: n.id, text: n.text, createdAt: n.createdAt, createdBy: n.createdBy }))
      : [];
    res.json({
      punch: { id: punch.id, type: punch.type, at: punch.at, station: punch.meta?.station ?? null, photo: punch.meta?.photo ?? null },
      employee: { id: e.id, name: e.name }, ...clockView(st), duplicate: !created, notes,
      ticket: notes.length ? issueTicket(device.id, e.id) : undefined,
    });
    }
  }));

  registerKioskDeviceFeatureRoutes(app, { ctx, kioskEnabled, authenticateEmployee }); // shift notes and fix requests (device token)
  app.use("/api/kiosk", (_req: Request, res: Response) => res.status(404).json({ error: "Not found." }));
}

// ── Admin: devices and the rest of the time clock ─────────────────────────────
/** Admin endpoints for the time clock. Register after the admin auth middleware. */
export function registerTimeClockAdminRoutes(app: Express) {
  registerEmployeeRoutes(app);
  registerPunchRoutes(app);
  registerLiveRoutes(app);

  app.get("/api/sites/:siteId/kiosk-devices", h(async (req, res) => {
    const siteId = String(req.params.siteId);
    res.json((await loadDevices()).filter((d) => d.siteId === siteId).map(deviceView));
  }));
  app.post("/api/sites/:siteId/kiosk-devices", h(async (req, res) => {
    const site = await settings.getSite(String(req.params.siteId));
    if (!site) return res.status(404).json({ error: "Location not found." });
    const { name } = z.object({ name: z.string().trim().min(1).max(60).default("Time clock") }).parse(req.body ?? {});
    const { device, token, pairCode } = await createDevice(site.id, name);
    res.json({ device: deviceView(device), token, pairCode, pairPath: `/kiosk#pair=${token}` });
  }));
  app.delete("/api/sites/:siteId/kiosk-devices/:id", h(async (req, res) => {
    res.json({ ok: await revokeDevice(String(req.params.id), String(req.params.siteId)) });
  }));
  app.put("/api/sites/:siteId/kiosk-devices/:id/options", h(async (req, res) => {
    const patch = z.object({
      photo: z.boolean().optional(),
      loginMode: z.enum(DEVICE_LOGIN_MODES).optional(),
      idleSeconds: z.number().int().min(IDLE_MIN).max(IDLE_MAX).optional(),
      stations: z.boolean().optional(),
    }).strict().parse(req.body ?? {});
    const d = await setDeviceOptions(String(req.params.siteId), String(req.params.id), patch);
    if (!d) return res.status(404).json({ error: "Device not found." });
    res.json(deviceView(d));
  }));
  app.get("/api/sites/:siteId/kiosk-manager-pin", h(async (req, res) => {
    res.json({ set: await managerPinSet(String(req.params.siteId)) });
  }));
  app.put("/api/sites/:siteId/kiosk-manager-pin", h(async (req, res) => {
    const site = await settings.getSite(String(req.params.siteId));
    if (!site) return res.status(404).json({ error: "Location not found." });
    const { pin } = z.object({ pin: z.string().regex(MANAGER_PIN_RE, "Use 4 to 8 digits.").nullable() }).parse(req.body ?? {});
    if (pin) {
      const weak = weakPinReason(pin);
      if (weak) return res.status(400).json({ error: weak, code: "weak_pin" });
      if (await pinInUse(site.id, pin)) return res.status(409).json({ error: "An employee at this location uses that PIN. Choose a different manager PIN.", code: "pin_in_use" });
    }
    await setManagerPin(site.id, pin);
    res.json({ set: !!pin });
  }));
}

// ── KIOSK_HOST: a hostname that serves only the kiosk ────────────────────────
let kioskAssets: Set<string> | null = null;

/** Every file the kiosk page loads, from Vite's build manifest: its chunks, CSS and assets, including chunks loaded on demand. */
export function kioskAssetsFromManifest(manifest: Record<string, { file: string; css?: string[]; assets?: string[]; imports?: string[]; dynamicImports?: string[] }>): Set<string> {
  const set = new Set<string>();
  const walk = (key: string) => {
    const m = manifest[key];
    if (!m || set.has(`/${m.file}`)) return;
    set.add(`/${m.file}`);
    for (const c of m.css ?? []) set.add(`/${c}`);
    for (const a of m.assets ?? []) set.add(`/${a}`);
    for (const i of m.imports ?? []) walk(i);
    // Chunks loaded on demand too: the face check's MediaPipe bundle is a dynamic
    // import. Without it the kiosk hostname answered 404, the detector never
    // loaded and every punch was refused ("couldn't check for a face").
    for (const i of m.dynamicImports ?? []) walk(i);
  };
  walk("kiosk.html");
  return set;
}

/** Files the kiosk page needs, read from Vite's build manifest. */
function kioskAssetSet(): Set<string> {
  if (kioskAssets) return kioskAssets;
  let set = new Set<string>();
  try {
    const base = typeof __dirname !== "undefined" ? path.resolve(__dirname, "public") : path.resolve(process.cwd(), "dist", "public");
    set = kioskAssetsFromManifest(JSON.parse(fs.readFileSync(path.join(base, ".vite", "manifest.json"), "utf8")));
  } catch { /* no build manifest (development) */ }
  kioskAssets = set;
  return set;
}


const DEV_PREFIXES = ["/@vite/", "/@fs/", "/@id/", "/@react-refresh", "/node_modules/", "/src/", "/vite-hmr"];

/**
 * When KIOSK_HOST is set (comma-separated hostnames) and a request arrives for
 * that host, only the kiosk page, its assets, /api/kiosk/* and /api/health are
 * served; "/" redirects to /kiosk. Read on every request so it can be changed
 * without code changes (and tested).
 */
/** A Host header or KIOSK_HOST entry in one form: lowercase, no port, no trailing dot ("kiosk.example.com." is the same host). */
function normalizeHost(h: unknown): string {
  return String(h ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
}

export function kioskHostGuard() {
  return (req: Request, res: Response, next: NextFunction) => {
    const hosts = (process.env.KIOSK_HOST ?? "").split(",").map(normalizeHost).filter(Boolean);
    if (!hosts.length) return next();
    if (!hosts.includes(normalizeHost(req.headers.host))) return next();
    const p = req.path;
    if (p === "/" && (req.method === "GET" || req.method === "HEAD")) return res.redirect(302, "/kiosk");
    if (p === "/api/health" || p.startsWith("/api/kiosk/") || p === "/kiosk" || p === "/kiosk/" || p === "/favicon.svg") return next();
    // Installable kiosk (home-screen icon, manifest, the static-shell service worker,
    // and the Android app's Digital Asset Links file)
    if (p === "/kiosk.webmanifest" || p === "/sw.js" || p === "/.well-known/assetlinks.json" || /^\/icons\/[\w.-]+$/.test(p)) return next();
    if (kioskAssetSet().has(p)) return next();
    if (process.env.NODE_ENV !== "production" && DEV_PREFIXES.some((x) => p.startsWith(x))) return next();
    if (p.startsWith("/api/")) return res.status(404).json({ error: "Not found." });
    res.status(404).type("text/plain").send("Not found");
  };
}
