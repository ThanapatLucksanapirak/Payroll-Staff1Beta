// Kiosk ↔ server. The device token lives in localStorage and is sent as
// X-Kiosk-Token; the kiosk never uses the admin session.
//
// Offline: punches that can't be sent are kept in a local queue with the
// device's timestamp and a client-generated id, and are replayed in order when
// the connection is back. The server ignores ids it has already stored. A punch
// leaves the queue only when the server says it's saved, or kept for a manager.
import type { ClockStatus, PunchType } from "@shared/punches";
import { safeStorage } from "@/lib/storage";

const TOKEN_KEY = "kiosk.token";
const STATE_KEY = "kiosk.state";
const QUEUE_KEY = "kiosk.queue";
const OFFSET_KEY = "kiosk.clockOffset";

export interface RosterEmployee { id: string; name: string; role: string; status: ClockStatus; since: string | null; /** Face match on: take a photo even when this device's photos are off. */ facePhoto?: boolean }
/** Per-device options and location extras (older servers send none). */
export interface KioskOptions { photo: boolean; idleSeconds: number; stations: string[]; breakReminderHours: number | null }
export interface KioskState {
  device: { id: string; name: string };
  site: { id: string; name: string; color: string; timezone: string; loginMode: "pin" | "name_pin"; enabled: boolean; managerPinSet?: boolean };
  options?: KioskOptions;
  serverTime: string;
  /** Seconds left on a wrong-PIN lock of this device (0 when not locked). */
  pinLockSeconds?: number;
  employees: RosterEmployee[];
}
/** Today's numbers for the person at the kiosk (no pay). */
export interface DayInfo {
  status: ClockStatus;
  since: string | null;
  shiftStart?: string | null;
  todayMinutes: number;
  breakMinutes?: number;
  breaks?: number;
  station?: string | null;
  breakDue?: boolean;
  minutesWithoutBreak?: number;
}
export interface Identified extends DayInfo {
  employee: { id: string; name: string; role: string };
  actions: PunchType[];
  ticket?: string;
  /** Face match on for them: take a photo even when this device's photos are off. */
  facePhoto?: boolean;
}
export interface KioskNote { id: string; text: string; createdAt: string; createdBy: string }
export interface PunchResult extends DayInfo {
  punch: { id: string; type: PunchType; at: string; station?: string | null; photo?: "saved" | "none" | null };
  employee: { id: string; name: string };
  duplicate: boolean;
  notes?: KioskNote[];
  ticket?: string;
}
export interface QueuedPunch {
  id: string; type: PunchType; employeeId: string; name: string; pin: string; at: string; tries: number;
  station?: string | null;
  /** JPEG data URL, null when the camera was unavailable, absent when photos are off. */
  photo?: string | null;
  /** The location it was made at (absent on punches queued by older versions). */
  siteId?: string;
  /** When the server last refused it without recording it. */
  refusedAt?: number;
}

/** Keep at most this many photos in the offline queue (browser storage is small). */
export const MAX_QUEUED_PHOTOS = 20;

export class KioskError extends Error {
  constructor(public status: number, message: string, public code?: string, public body?: any) { super(message); }
  /**
   * No answer from the server (offline, timeout, or the server is down). A
   * refusal the server itself sent (it has a code, such as "photo" when the face
   * check is unavailable or busy) is an answer: it's shown, never queued.
   */
  get offline() { return this.status === 0 || (this.status >= 502 && !this.code); }
}

export const token = {
  get: () => safeStorage.get(TOKEN_KEY),
  set: (t: string) => safeStorage.set(TOKEN_KEY, t),
  clear: () => { safeStorage.remove(TOKEN_KEY); safeStorage.remove(STATE_KEY); },
};

export async function request<T>(method: string, url: string, body?: unknown, timeoutMs = 8000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const headers: Record<string, string> = {};
  const t = token.get();
  if (t) headers["X-Kiosk-Token"] = t;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal, cache: "no-store" });
  } catch {
    throw new KioskError(0, "No connection to the server.");
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => "");
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new KioskError(res.status, json?.error || res.statusText || "Something went wrong.", json?.code, json);
  return json as T;
}

// ── Cached state (used while offline) ─────────────────────────────────────────
export const cache = {
  get: () => safeStorage.getJSON<KioskState | null>(STATE_KEY, null),
  set: (s: KioskState) => safeStorage.setJSON(STATE_KEY, s),
};

/** Server clock minus device clock, so offline punches carry server-aligned times. */
export const clockOffset = {
  get: () => Number(safeStorage.get(OFFSET_KEY)) || 0,
  set: (ms: number) => safeStorage.set(OFFSET_KEY, String(Math.round(ms))),
};
export const serverNow = () => Date.now() + clockOffset.get();

// ── Offline queue ─────────────────────────────────────────────────────────────
export const queue = {
  all: () => safeStorage.getJSON<QueuedPunch[]>(QUEUE_KEY, []),
  save: (q: QueuedPunch[]) => safeStorage.setJSON(QUEUE_KEY, q),
  add(p: QueuedPunch) {
    const cur = this.all();
    // Browser storage is limited: past a few photos, keep the punch and record "no photo".
    const item = p.photo && cur.filter((x) => x.photo).length >= MAX_QUEUED_PHOTOS ? { ...p, photo: null } : p;
    this.save([...cur, item]);
    // If storage is full the write is silently dropped: never lose a punch over a photo.
    const kept = () => this.all().some((x) => x.id === item.id);
    if (!kept()) this.save([...cur, item].map((x) => (x.photo ? { ...x, photo: null } : x)));
    return kept();
  },
  /** Punches made while this tablet was at another location. */
  elsewhere(siteId: string) { return this.all().filter((x) => x.siteId && x.siteId !== siteId); },
  remove(id: string) { this.save(this.all().filter((x) => x.id !== id)); },
  /** Note the location on punches queued before they carried one. */
  stamp(siteId: string) {
    const cur = this.all();
    if (cur.some((x) => !x.siteId)) this.save(cur.map((x) => (x.siteId ? x : { ...x, siteId })));
  },
};

/** A random v4 UUID. crypto.randomUUID needs HTTPS; getRandomValues works everywhere. */
export function uuid(): string {
  const c: Crypto | undefined = (globalThis as any).crypto;
  if (c?.randomUUID) { try { return c.randomUUID(); } catch { /* insecure context */ } }
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface FlushResult {
  sent: number;
  /** Not accepted, but recorded for a manager to check on Live. */
  held: QueuedPunch[];
  /** Refused and not recorded: still in the queue. */
  refused: { item: QueuedPunch; message: string }[];
  unpaired: boolean;
  remaining: number;
}

/** How long a refused punch waits before it's sent again by itself (a wrong PIN counts toward the tablet's lock each time). */
const REFUSED_RETRY_MS = 60 * 60_000;

let flushing: Promise<FlushResult> | null = null;
/**
 * Send queued punches in order. Stops at the first one that can't be sent yet.
 * `siteId`: this tablet's location; punches made at another one stay here.
 * `force`: also send the ones refused a short while ago.
 */
export function flushQueue({ siteId, force }: { siteId?: string | null; force?: boolean } = {}): Promise<FlushResult> {
  if (flushing) return flushing;
  flushing = (async () => {
    const out: FlushResult = { sent: 0, held: [], refused: [], unpaired: false, remaining: 0 };
    const tried = new Set<string>();
    const ready = (x: QueuedPunch) => !tried.has(x.id) && !(siteId && x.siteId && x.siteId !== siteId)
      && (force || !x.refusedAt || Math.abs(Date.now() - x.refusedAt) >= REFUSED_RETRY_MS);
    for (;;) {
      const item = queue.all().find(ready);
      if (!item) break;
      tried.add(item.id);
      try {
        const r = await request<(Partial<PunchResult> & { held?: boolean }) | null>("POST", "/api/kiosk/punch", {
          id: item.id, type: item.type, pin: item.pin, employeeId: item.employeeId, name: item.name, at: item.at,
          ...(item.station ? { station: item.station } : {}), ...(item.photo !== undefined ? { photo: item.photo } : {}),
        }, 15_000);
        // Any page can answer 200 (a Wi-Fi sign-in page, say): only the server's own answer counts.
        if (!r || !(r.punch || r.held || r.duplicate)) throw new KioskError(0, "No connection to the server.");
        if (r.held) out.held.push(item); else out.sent++;
        queue.remove(item.id);
      } catch (err) {
        const e = err as KioskError;
        if (e.code === "device") { out.unpaired = true; break; }
        if (e.body && e.body.held) { out.held.push(item); queue.remove(item.id); continue; }
        if (e.offline || e.status === 429 || e.status >= 500) {
          queue.save(queue.all().map((x) => (x.id === item.id ? { ...x, tries: x.tries + 1 } : x)));
          break;
        }
        // Refused, and the server didn't say it's recorded: keep it here and go on with the next.
        out.refused.push({ item, message: e.message });
        queue.save(queue.all().map((x) => (x.id === item.id ? { ...x, refusedAt: Date.now() } : x)));
      }
    }
    out.remaining = queue.all().length;
    return out;
  })().finally(() => { flushing = null; });
  return flushing;
}

/**
 * Set this tablet up with a new pairing. Unsent punches are first sent under the
 * old one; any left stay in the queue (the new pairing sends them when it's for
 * the same location). Returns false when it already had this pairing.
 */
export async function switchPairing(next: string): Promise<boolean> {
  const old = token.get();
  if (old === next) return false;
  // Only when this pairing's location is known: never send punches to another one.
  const siteId = cache.get()?.site.id;
  if (old && siteId && queue.all().length) await flushQueue({ siteId, force: true }).catch(() => undefined);
  token.clear();
  token.set(next);
  return true;
}

/** "1 punch (Ana Ruiz)" or "3 punches (Ana Ruiz, Ben Lee)", for messages about unsent punches. */
export function punchesOf(list: QueuedPunch[], what = "punch"): string {
  const names = [...new Set(list.map((x) => x.name))];
  return `${list.length} ${what}${list.length === 1 ? "" : "es"} (${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""})`;
}
