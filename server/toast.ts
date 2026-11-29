// Toast Labor API: employees, for Employees → Sync.
//
// Credentials are per location: a client id and secret from Toast (standard API
// access is read-only, which is enough to bring people in; sending changes back
// needs a Toast integration with labor.employees:write) and the restaurant's GUID.
// They are kept in app settings under `toast:<siteId>` and never sent to the browser.
//
// Toast allows at most 2 sign-ins (tokens) an hour per API client and may suspend
// access beyond that, so the token is kept in settings with its expiry and reused
// across restarts, and by every location that uses the same client (a restaurant
// group usually has one; the restaurant is only a header on each call).
import type { Express, NextFunction, Request as XRequest, Response as XResponse } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "./db";

export class ToastError extends Error {
  code?: string;
  /** Toast's HTTP status when it answered. */
  httpStatus?: number;
  constructor(message: string, public status = 502) { super(message); }
}

export const toastCredsSchema = z.object({
  clientId: z.string().trim().min(4).max(200),
  clientSecret: z.string().trim().min(4).max(400),
  restaurantGuid: z.string().trim().regex(/^[0-9a-fA-F-]{8,64}$/, "Enter the restaurant GUID from Toast."),
  /** Toast API host: production by default, or a Toast sandbox. Only *.toasttab.com. */
  host: z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.toasttab\.com$/, "The Toast API host must end in .toasttab.com.").default("ws-api.toasttab.com"),
});
export type ToastCreds = z.infer<typeof toastCredsSchema>;
interface StoredToken { token: string; expiresAt: number; host: string; clientId: string; secret: string }
export interface ToastLogin { at: number }

export const toastKey = (siteId: string) => `toast:${siteId}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** One token and one sign-in count per Toast API client (host + client id), not per location. */
const clientOf = (c: ToastCreds) => sha(`${c.host}\n${c.clientId}`).slice(0, 24);
const tokenKey = (c: ToastCreds) => `toast_token:c:${clientOf(c)}`;
const loginsKey = (c: ToastCreds) => `toast_logins:c:${clientOf(c)}`;
export const isToastSecret = (k: string) => k.startsWith("toast:") || k.startsWith("toast_token:");

export async function getToastCreds(siteId: string): Promise<ToastCreds | null> {
  const raw = await (await db()).getSetting(toastKey(siteId));
  if (!raw) return null;
  try { const p = toastCredsSchema.safeParse(JSON.parse(raw)); return p.success ? p.data : null; } catch { return null; }
}
export async function setToastCreds(siteId: string, creds: ToastCreds | null) {
  const store = await db();
  if (creds) await store.setSetting(toastKey(siteId), JSON.stringify(creds));
  else await store.deleteSetting(toastKey(siteId)).catch(() => undefined);
}

/** Per-request limit in ms. A test hook. */
export const toastTimeout = { ms: 20000 };
const MAX_RETRIES = 3;
const MAX_LOGINS_PER_HOUR = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function raw(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; data: any; headers: Headers }> {
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), toastTimeout.ms);
    try {
      let res: Response;
      try {
        res = await fetch(url, {
          method: init.method ?? "GET",
          headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal: ctl.signal,
        });
      } catch (err: any) {
        throw new ToastError(`Could not reach Toast: ${ctl.signal.aborted ? "Toast took too long to answer." : err.message}`);
      }
      // Rate limited or a passing outage. Writes are only retried on 429 (Toast didn't take them);
      // a 5xx on a write may have gone through, so the caller decides.
      const write = (init.method ?? "GET") !== "GET";
      if ((res.status === 429 || (res.status >= 500 && !write)) && attempt < MAX_RETRIES) {
        const after = Number(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => undefined);
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 5000) : 500 * 2 ** attempt);
        continue;
      }
      let text = "";
      try { text = await res.text(); } catch {
        // Only a 4xx is a refusal; a 2xx whose body was lost may well have gone through.
        throw Object.assign(new ToastError(`Toast sent a reply that couldn't be read (status ${res.status}).`), { httpStatus: res.status >= 400 && res.status < 500 ? res.status : undefined });
      }
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = undefined; }
      return { status: res.status, data, headers: res.headers };
    } finally { clearTimeout(timer); }
  }
}

function fail(status: number, data: any, what: string): never {
  const detail = data && typeof data === "object" ? (data.message ?? data.developerMessage ?? data.error ?? "") : "";
  if (status === 401) throw Object.assign(new ToastError("Toast rejected the API credentials. Check them in Settings → Locations.", 400), { httpStatus: 401, code: "UNAUTHORIZED" });
  if (status === 403) throw Object.assign(new ToastError(`Toast didn't allow ${what}.${detail ? ` (${detail})` : ""}`, 400), { httpStatus: 403, code: "FORBIDDEN" });
  if (status === 429) throw Object.assign(new ToastError("Toast is limiting requests right now. Wait a minute and try again.", 503), { httpStatus: 429, code: "RATE_LIMITED" });
  const e = new ToastError(detail ? `Toast: ${detail}` : `Toast returned ${status} for ${what}.`);
  if (status < 500) e.httpStatus = status;
  e.code = status === 404 ? "NOT_FOUND" : undefined;
  throw e;
}

/** Sign-ins in progress, per client, so callers at the same moment share one. */
const signingIn = new Map<string, Promise<string>>();

/** A Toast token, reused until shortly before it expires. */
function token(creds: ToastCreds): Promise<string> {
  // Shared only with callers using the same secret: a mistyped secret must never ride on a good sign-in.
  const key = `${tokenKey(creds)}|${sha(creds.clientSecret)}`;
  const running = signingIn.get(key);
  if (running) return running;
  const p = signIn(creds).finally(() => signingIn.delete(key));
  signingIn.set(key, p);
  return p;
}

async function signIn(creds: ToastCreds): Promise<string> {
  const store = await db();
  let saved: StoredToken | null = null;
  try { saved = JSON.parse((await store.getSetting(tokenKey(creds))) ?? "null"); } catch { saved = null; }
  // Reused only for the same client and secret (a mistyped secret must not ride on a good token).
  if (saved && saved.host === creds.host && saved.clientId === creds.clientId && saved.secret === sha(creds.clientSecret)
    && saved.expiresAt - 5 * 60_000 > Date.now()) return saved.token;
  // Never more than 2 sign-ins an hour (Toast's limit), even across restarts and locations.
  let logins: number[] = [];
  try { logins = JSON.parse((await store.getSetting(loginsKey(creds))) ?? "[]"); } catch { logins = []; }
  logins = (Array.isArray(logins) ? logins : []).filter((t) => typeof t === "number" && Date.now() - t < 3600_000);
  if (logins.length >= MAX_LOGINS_PER_HOUR) {
    throw new ToastError("Toast allows only 2 sign-ins an hour and both were used. Try again later.", 503);
  }
  // Counted before sending: a sign-in whose answer is lost may still have made a token.
  const at = Date.now();
  await store.setSetting(loginsKey(creds), JSON.stringify([...logins, at]));
  const r = await raw(`https://${creds.host}/authentication/v1/authentication/login`, {
    method: "POST",
    body: { clientId: creds.clientId, clientSecret: creds.clientSecret, userAccessType: "TOAST_MACHINE_CLIENT" },
  });
  if (r.status !== 200) {
    // A clear refusal made no token, so it doesn't use up a sign-in.
    if (r.status >= 400 && r.status < 500 && r.status !== 429) await store.setSetting(loginsKey(creds), JSON.stringify(logins)).catch(() => undefined);
    fail(r.status, r.data, "signing in");
  }
  const t = r.data?.token;
  const access = typeof t?.accessToken === "string" ? t.accessToken : null;
  if (!access) throw new ToastError("Toast's sign-in reply couldn't be read.");
  const expiresIn = Number(t.expiresIn);
  const next: StoredToken = { token: access, host: creds.host, clientId: creds.clientId, secret: sha(creds.clientSecret), expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000) };
  await store.setSetting(tokenKey(creds), JSON.stringify(next));
  return access;
}

async function api(siteId: string, creds: ToastCreds, path: string, init: { method?: string; body?: unknown } = {}, what = "this") {
  const tk = await token(creds);
  const r = await raw(`https://${creds.host}${path}`, {
    method: init.method, body: init.body,
    headers: { Authorization: `Bearer ${tk}`, "Toast-Restaurant-External-ID": creds.restaurantGuid },
  });
  if (r.status === 401) {
    // Drop the token only if it's still the one that was refused (another call may have renewed it).
    const store = await db();
    try { if (JSON.parse((await store.getSetting(tokenKey(creds))) ?? "null")?.token === tk) await store.deleteSetting(tokenKey(creds)); } catch { /* keep going */ }
  }
  if (r.status < 200 || r.status >= 300) fail(r.status, r.data, what);
  if (r.data === undefined) throw new ToastError("Toast sent a reply that couldn't be read. Try again in a minute.");
  return r.data;
}

// ── Employees ─────────────────────────────────────────────────────────────────
export interface ToastEmployee {
  guid: string;
  /** Legal first name. */
  firstName: string;
  /** The name they go by, when set in Toast (shown instead of the first name). */
  chosenName: string;
  lastName: string; email: string; phone: string; deleted: boolean; modifiedDate: string | null;
}
/** Country codes Toast is used with; a number is split into code and national part by these. */
const COUNTRY_CODES = ["1", "44", "353"];
function toEmployee(e: any): ToastEmployee | null {
  if (!e || typeof e !== "object" || typeof e.guid !== "string" || !e.guid) return null;
  const cc = typeof e.phoneNumberCountryCode === "string" && e.phoneNumberCountryCode ? e.phoneNumberCountryCode.replace(/\D/g, "") : "";
  const num = typeof e.phoneNumber === "string" ? e.phoneNumber : "";
  return {
    guid: e.guid,
    firstName: String(e.firstName ?? ""),
    chosenName: typeof e.chosenName === "string" ? e.chosenName.trim() : "",
    lastName: String(e.lastName ?? ""),
    email: String(e.email ?? ""),
    // A US/Canada number stored without a country code is read as +1, so it compares with the app's.
    phone: !num ? "" : num.trim().startsWith("+") ? num : cc ? `+${cc}${num}` : /^\D*(\d\D*){10}$/.test(num) ? `+1${num.replace(/\D/g, "")}` : num,
    deleted: e.deleted === true,
    modifiedDate: typeof e.modifiedDate === "string" ? e.modifiedDate : null,
  };
}

/** Every employee at the restaurant, archived ones included. */
export async function listToastEmployees(siteId: string, creds: ToastCreds): Promise<ToastEmployee[]> {
  const data = await api(siteId, creds, "/labor/v1/employees", {}, "reading employees");
  if (!Array.isArray(data)) throw new ToastError("Toast sent an employee list that couldn't be read. Try again in a minute.");
  const out: ToastEmployee[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    const e = toEmployee(raw);
    if (!e || seen.has(e.guid)) continue;
    seen.add(e.guid);
    out.push(e);
  }
  return out;
}

export async function getToastEmployee(siteId: string, creds: ToastCreds, guid: string): Promise<ToastEmployee | null> {
  try {
    return toEmployee(await api(siteId, creds, `/labor/v1/employees/${encodeURIComponent(guid)}`, {}, "reading an employee"));
  } catch (err) {
    if (err instanceof ToastError && err.code === "NOT_FOUND") return null;
    throw err;
  }
}

/** Toast refuses these characters in names. */
export const TOAST_BAD_CHARS = /[{}<>$=\\;%]/;

/** Split "+44 7700…" into Toast's country code and number, or null when it can't be. */
export function toastPhone(phone: string): { phoneNumber: string; phoneNumberCountryCode: string } | null {
  const d = phone.replace(/[^\d+]/g, "");
  if (!d.startsWith("+")) return null;
  const cc = COUNTRY_CODES.find((c) => d.startsWith(`+${c}`));
  if (!cc) return null;
  const rest = d.slice(cc.length + 1);
  return rest.length >= 6 && rest.length <= 12 ? { phoneNumber: rest, phoneNumberCountryCode: cc } : null;
}

/** A reason Toast would refuse this name, or null. */
export function toastNameProblem(name: string): string | null {
  return TOAST_BAD_CHARS.test(name) ? "Toast doesn't allow these characters in names: { } < > $ = \\ ; %" : null;
}

export async function createToastEmployee(siteId: string, creds: ToastCreds, f: { firstName: string; lastName: string; email: string; phone: string }): Promise<ToastEmployee> {
  const body: any = { entityType: "RestaurantUser", firstName: f.firstName, lastName: f.lastName };
  if (f.email) body.email = f.email;
  if (f.phone) {
    const p = toastPhone(f.phone);
    if (!p) throw Object.assign(new ToastError("Toast needs the phone number with a +1, +44 or +353 country code."), { httpStatus: 400 });
    Object.assign(body, p);
  }
  const e = toEmployee(await api(siteId, creds, "/labor/v1/employees", { method: "POST", body }, "adding employees"));
  if (!e) throw new ToastError("Toast sent a reply that couldn't be read. Look in Toast before trying again.");
  return e;
}

/**
 * Toast can only change names this way (not email or phone). The app's first name goes
 * to Toast's chosen name, so the legal first name (used for payroll in Toast) is never
 * overwritten with a nickname; it's only left out when it already says the same.
 */
export async function renameToastEmployee(siteId: string, creds: ToastCreds, guid: string, f: { first: string; lastName: string }, now: ToastEmployee): Promise<ToastEmployee> {
  const body: Record<string, string> = { lastName: f.lastName };
  if (f.first !== now.firstName || now.chosenName) body.chosenName = f.first;
  const e = toEmployee(await api(siteId, creds, `/labor/v1/employees/${encodeURIComponent(guid)}`, { method: "PATCH", body }, "changing employees"));
  if (!e) throw new ToastError("Toast sent a reply that couldn't be read. Look in Toast before trying again.");
  return e;
}

/** Archive (inactive) or bring back. Toast refuses to archive someone with an open time entry. */
export async function setToastEmployeeActive(siteId: string, creds: ToastCreds, guid: string, active: boolean): Promise<ToastEmployee> {
  const path = `/labor/v1/employees/${encodeURIComponent(guid)}${active ? "/unarchive" : ""}`;
  await api(siteId, creds, path, { method: active ? "PUT" : "DELETE" }, active ? "bringing back employees" : "archiving employees");
  const e = await getToastEmployee(siteId, creds, guid);
  if (!e) throw new ToastError("Toast no longer has this employee.");
  return e;
}

/** Drop a client's saved token once no location uses that client any more. */
async function forgetUnusedToken(c: ToastCreds) {
  const store = await db();
  const others = (await store.allSettings()).filter((s) => s.key.startsWith("toast:"));
  const stillUsed = others.some((s) => {
    try { const o = toastCredsSchema.safeParse(JSON.parse(s.value)); return o.success && clientOf(o.data) === clientOf(c); } catch { return false; }
  });
  if (!stillUsed) await store.deleteSetting(tokenKey(c)).catch(() => undefined);
}

// ── Connection routes (owner/admin: not in the access POLICY, so admin by default) ──
type Handler = (req: XRequest, res: XResponse) => Promise<unknown>;
const h = (fn: Handler) => (req: XRequest, res: XResponse, next: NextFunction) => { fn(req, res).catch(next); };

export function registerToastRoutes(app: Express, deps: { siteExists: (id: string) => Promise<boolean>; audit: (req: XRequest, res: XResponse, action: string, detail: string) => void }) {
  app.get("/api/sites/:id/toast", h(async (req, res) => {
    const id = String(req.params.id);
    if (!(await deps.siteExists(id))) return res.status(404).json({ error: "Location not found." });
    const c = await getToastCreds(id);
    // Never the secret.
    res.json(c ? { connected: true, restaurantGuid: c.restaurantGuid, host: c.host, clientId: c.clientId } : { connected: false });
  }));
  app.put("/api/sites/:id/toast", h(async (req, res) => {
    const id = String(req.params.id);
    if (!(await deps.siteExists(id))) return res.status(404).json({ error: "Location not found." });
    const creds = toastCredsSchema.parse(req.body ?? {});
    // Check the details work before saving them. The saved connection and its token are
    // untouched until they do; the same client and secret reuse the token (no sign-in).
    const store = await db();
    let count: number;
    try {
      count = (await listToastEmployees(id, creds)).filter((e) => !e.deleted).length;
    } catch (err: any) {
      const status = err instanceof ToastError ? err.status : 500;
      return res.status(status >= 500 ? 502 : status).json({ error: err?.message ?? "Couldn't reach Toast." });
    }
    await store.setSetting(toastKey(id), JSON.stringify(creds));
    deps.audit(req, res, "toast.connect", `Toast connected (restaurant ${creds.restaurantGuid})`);
    res.json({ connected: true, employees: count });
  }));
  app.delete("/api/sites/:id/toast", h(async (req, res) => {
    const id = String(req.params.id);
    if (!(await deps.siteExists(id))) return res.status(404).json({ error: "Location not found." });
    const was = await getToastCreds(id);
    await setToastCreds(id, null);
    if (was) await forgetUnusedToken(was);
    deps.audit(req, res, "toast.disconnect", "Toast disconnected");
    res.json({ connected: false });
  }));
}
