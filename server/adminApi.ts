// Admin API v1 (/api/admin/v1): lets the owner's dashboard ("Mission Control")
// list, add, change and switch off the people who can sign in to this app.
// Employees (time clock and portal) are payroll records, not sign-ins, and are
// not part of it.
//
// The rules:
// - A key is made by an owner in Settings → Users, shown once and stored as a
//   salted hash. It can be replaced, removed, and is never logged.
// - A key is only accepted from the private network (Tailscale), never through
//   the public address: a request that came through the Cloudflare tunnel, or
//   for the public hostname, is refused before the key is even looked at.
// - 60 calls a minute per key. 10 wrong tries in 15 minutes lock the key until
//   an owner unlocks or replaces it; the owners are emailed.
// - Every call names the person using the dashboard (X-Acting-User); changes
//   are written to the activity log as "Mission Control on behalf of <email>".
// - No delete: someone who leaves is switched off (active: false), which signs
//   them out everywhere and keeps their history.
// - The owner role can't be given, changed or switched off here.
// - Answers never carry a secret (no password or PIN hashes, two-factor seeds
//   or session tokens): each one is built field by field.
//
// These routes use their own key, never the admin session, so they are
// registered BEFORE the session middleware (like the kiosk and the portal).
import { createHash, randomBytes } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { actorOf, audit } from "./audit";
import { currentUser, loginThrottle, passwordKey, recordLogin } from "./auth";
import { db } from "./db";
import { brandName, brandedHtml, sendEmail } from "./email";
import { safeEqual, verifyHash } from "./passwords";
import { ROLES, ROLE_LABELS, type Role, type UserRecord, UserError, createUser, displayNameSchema, getUser, listUsers, updateUser, usernameSchema } from "./users";

export const ADMIN_API_PREFIX = "/api/admin/v1";
/** Where the keys live (one JSON array). Never in backups: see NEVER_BACKED_UP. */
export const KEYS_SETTING = "integration:keys";
export const SCOPES = ["users:read", "users:write"] as const;
export type Scope = (typeof SCOPES)[number];

const RATE_PER_MINUTE = 60;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_KEYS = 10;
const KEY_RE = /^pak_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

let clock: () => number = Date.now;
/** Tests only: move time (the per-minute limit). */
export function setClockForTests(fn: (() => number) | null) { clock = fn ?? Date.now; }

// ── Keys ─────────────────────────────────────────────────────────────────────
interface KeyRecord {
  id: string;
  name: string;
  scopes: Scope[];
  salt: string;
  /** SHA-256 of salt + the key's secret part (256 random bits, so a fast hash is enough). */
  hash: string;
  createdAt: string;
  createdBy: string;
  rotatedAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Set after too many wrong tries; cleared by an owner (unlock or replace). */
  lockedAt: string | null;
}

export interface PublicKey { id: string; name: string; scopes: Scope[]; status: "active" | "locked" | "removed"; createdAt: string; createdBy: string; rotatedAt: string | null; lastUsedAt: string | null; removedAt: string | null; lockedAt: string | null }

const toPublicKey = (k: KeyRecord): PublicKey => ({
  id: k.id, name: k.name, scopes: [...k.scopes], status: k.revokedAt ? "removed" : k.lockedAt ? "locked" : "active",
  createdAt: k.createdAt, createdBy: k.createdBy, rotatedAt: k.rotatedAt, lastUsedAt: k.lastUsedAt, removedAt: k.revokedAt, lockedAt: k.lockedAt,
});

const hashSecret = (salt: string, secret: string) => createHash("sha256").update(`${salt}.${secret}`).digest("hex");
function mint(id: string) {
  const secret = randomBytes(32).toString("base64url");
  const salt = randomBytes(16).toString("base64url");
  return { token: `pak_${id}_${secret}`, salt, hash: hashSecret(salt, secret) };
}

let chain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

async function readKeys(): Promise<KeyRecord[]> {
  try {
    const v = JSON.parse((await (await db()).getSetting(KEYS_SETTING)) || "[]");
    return Array.isArray(v) ? v.filter((k) => k && typeof k.id === "string" && typeof k.hash === "string" && typeof k.salt === "string" && Array.isArray(k.scopes)) : [];
  } catch { return []; }
}
/** Change the keys under a lock (read, change, write), so two requests never lose an update. */
function changeKeys<T>(fn: (keys: KeyRecord[]) => T): Promise<T> {
  return locked(async () => {
    const keys = await readKeys();
    const out = fn(keys);
    await (await db()).setSetting(KEYS_SETTING, JSON.stringify(keys));
    return out;
  });
}

// Wrong tries and the per-minute count are kept in memory (per key id).
const failures = new Map<string, { n: number; until: number }>();
const calls = new Map<string, number[]>();
const lastUsedWrite = new Map<string, number>();

/** Tell the owners a key was locked (activity log always; email when it is set up). */
async function keyLocked(key: KeyRecord, ip: string) {
  audit({ userId: null, userName: "Admin API", ip, action: "integration.key-locked", target: `key:${key.id}`, detail: `key "${key.name}" locked after ${MAX_FAILURES} wrong tries` });
  try {
    const owners = (await listUsers()).filter((u) => u.role === "owner" && u.active && u.notificationEmail).map((u) => u.notificationEmail!);
    if (!owners.length) return;
    const brand = await brandName();
    const paragraphs = [
      `The access key "${key.name}" was tried with the wrong secret ${MAX_FAILURES} times in 15 minutes, so it has been locked. Nothing can use it until an owner unlocks or replaces it.`,
      "If you weren't setting up the dashboard just now, replace the key: Settings → Users → Access keys.",
    ];
    await sendEmail({ to: owners, subject: `${brand}: an access key was locked`, text: paragraphs.join("\n\n"), html: brandedHtml({ brand, heading: "An access key was locked", paragraphs, footer: `You get this email because you're an owner in ${brand}.` }) });
  } catch { /* the activity log has it */ }
}

// ── Private network only ─────────────────────────────────────────────────────
// Tailscale hands out 100.64.0.0/10 and fd7a:115c:a1e0::/48. ADMIN_API_ALLOW
// (comma-separated addresses or CIDR ranges) replaces that list.
const DEFAULT_ALLOW = "100.64.0.0/10,fd7a:115c:a1e0::/48";
let allow: { raw: string; list: BlockList } | null = null;
function allowList(): BlockList {
  const raw = (process.env.ADMIN_API_ALLOW ?? "").trim() || DEFAULT_ALLOW;
  if (allow && allow.raw === raw) return allow.list;
  const list = new BlockList();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits] = part.split("/");
    const fam = isIP(addr);
    if (!fam) { console.error(`[admin-api] ADMIN_API_ALLOW: "${part}" is not an address or range; ignored.`); continue; }
    const type = fam === 6 ? "ipv6" : "ipv4";
    try { if (bits === undefined) list.addAddress(addr, type); else list.addSubnet(addr, Number(bits), type); } catch { console.error(`[admin-api] ADMIN_API_ALLOW: "${part}" is not a valid range; ignored.`); }
  }
  allow = { raw, list };
  return list;
}

const normalizeHost = (h: unknown) => String(h ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
const publicHosts = () => [process.env.APP_HOST, process.env.KIOSK_HOST].flatMap((v) => (v ?? "").split(",")).map(normalizeHost).filter(Boolean);

/** Why this request isn't from the private network, or null when it is. */
export function publicReason(req: Request): string | null {
  // The Cloudflare tunnel marks everything it carries.
  for (const name of Object.keys(req.headers)) if (name.startsWith("cf-") || name === "cdn-loop") return "came through the public address";
  if (publicHosts().includes(normalizeHost(req.headers.host))) return "asked for the public hostname";
  let ip = req.ip ?? "";
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  const fam = isIP(ip);
  if (!fam || !allowList().check(ip, fam === 6 ? "ipv6" : "ipv4")) return "caller is not on the private network";
  return null;
}

// ── Errors (the contract's shape) ────────────────────────────────────────────
class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public headers: Record<string, string> = {}) { super(message); }
}
const fail = (status: number, code: string, message: string, headers?: Record<string, string>) => new ApiError(status, code, message, headers);

/** Send any error from an admin API route as {"error":{"code","message"}}. Also used by the app's error handler for this prefix. */
export function sendAdminApiError(err: any, res: Response) {
  if (res.headersSent) return;
  if (err instanceof ApiError) {
    for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  if (err instanceof z.ZodError) {
    const first = err.issues[0];
    return res.status(400).json({ error: { code: "invalid_request", message: first ? `${first.path.join(".") || "body"}: ${first.message}` : "The request isn't valid." } });
  }
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: { code: "invalid_request", message: "The request body isn't valid JSON." } });
  if (err?.type === "entity.too.large") return res.status(400).json({ error: { code: "invalid_request", message: "The request body is too large." } });
  if (err instanceof UserError) {
    const code = err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : err.status === 403 ? "forbidden" : "invalid_request";
    return res.status([400, 403, 404, 409].includes(err.status) ? err.status : 400).json({ error: { code, message: err.message } });
  }
  if (err?.code === "SQLITE_BUSY" || err?.code === "SQLITE_LOCKED" || err?.code === "maintenance") {
    res.setHeader("Retry-After", "5");
    return res.status(503).json({ error: { code: "busy", message: "The app is busy for a moment. Try again." } });
  }
  console.error("[admin-api]", err);
  res.status(500).json({ error: { code: "server_error", message: "Something went wrong." } });
}
export const isAdminApiPath = (p: string) => p === ADMIN_API_PREFIX || p.startsWith(`${ADMIN_API_PREFIX}/`);

// ── People, as the contract describes them ───────────────────────────────────
interface ApiUser { id: string; email: string; name: string; role: Role; active: boolean; createdAt: string; lastSeenAt: string | null }

const emailOf = (u: Pick<UserRecord, "username" | "notificationEmail">) => {
  const e = (u.notificationEmail ?? "").trim() || (EMAIL_RE.test(u.username) ? u.username : "");
  return e.toLowerCase();
};
/** Built field by field on purpose: nothing else from the account can ever be included. */
const toApiUser = (u: UserRecord): ApiUser => ({
  id: u.id, email: emailOf(u), name: u.displayName || u.username, role: u.role, active: u.active, createdAt: u.createdAt, lastSeenAt: u.lastLoginAt,
});

const GRANTABLE = ROLES.filter((r) => r !== "owner");
const emailSchema = z.string().trim().toLowerCase().max(200).refine((v) => EMAIL_RE.test(v), "Enter a valid email address.");
const roleSchema = z.enum(ROLES, { message: `Use one of: ${GRANTABLE.join(", ")}.` });
const createSchema = z.object({ email: emailSchema, name: displayNameSchema.min(1, "Enter a name."), role: roleSchema }).strict();
const patchSchema = z.object({ name: displayNameSchema.min(1, "Enter a name.").optional(), role: roleSchema.optional(), active: z.boolean().optional() }).strict()
  .refine((v) => v.name !== undefined || v.role !== undefined || v.active !== undefined, "Send at least one of name, role or active.");

/** A sign-in username for a new person: their email when it can be one, else a name that can never be mistaken for somebody's email. */
function usernameFor(email: string, taken: (name: string) => boolean): string {
  if (usernameSchema.safeParse(email).success && !taken(email)) return email;
  const local = email.split("@")[0].replace(/[^A-Za-z0-9._-]/g, ".").slice(0, 40) || "user";
  for (;;) {
    const name = `${local}-${randomBytes(3).toString("hex")}`;
    if (!taken(name)) return name;
  }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

interface Caller { key: KeyRecord; acting: string }
const caller = (res: Response) => res.locals.adminApi as Caller;
const onBehalf = (req: Request, res: Response) => ({ userId: null, userName: `Mission Control on behalf of ${caller(res).acting}`, ip: req.ip ?? "" });
const via = (res: Response) => `(admin API, key "${caller(res).key.name}")`;

/** /api/admin/v1/*. Register BEFORE the admin session middleware. */
export function registerAdminApi(app: Express) {
  const P = ADMIN_API_PREFIX;

  // Gate: private network → key → per-minute limit → who is acting → scope.
  const gate = async (req: Request, res: Response) => {
    const why = publicReason(req);
    if (why) throw fail(403, "private_network_only", "This API only answers on the private network (Tailscale), never through the public address.");

    const ip = req.ip ?? "unknown";
    const ipKey = `admin-api:${ip}`;
    const unauthorized = () => fail(401, "unauthorized", "Missing or wrong access key.", { "WWW-Authenticate": "Bearer" });
    const blocked = loginThrottle(ipKey);
    if (blocked) throw fail(429, "rate_limited", blocked, { "Retry-After": "60" });
    const m = KEY_RE.exec((req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim());
    if (!m || !/^Bearer\s/i.test(req.header("authorization") ?? "")) throw unauthorized();
    const [, id, secret] = m;
    const key = (await readKeys()).find((k) => k.id === id);
    if (!key || key.revokedAt) { recordLogin(ipKey, false); throw unauthorized(); }
    // Always compare, so a locked key and a wrong secret take the same time.
    const ok = safeEqual(hashSecret(key.salt, secret), key.hash);
    if (key.lockedAt) throw fail(401, "key_locked", "This access key is locked after too many wrong tries. An owner can unlock or replace it in Settings → Users.", { "WWW-Authenticate": "Bearer" });
    const now = clock();
    if (!ok) {
      recordLogin(ipKey, false);
      const f = failures.get(id);
      const n = f && f.until > now ? f.n + 1 : 1;
      failures.set(id, { n, until: now + FAILURE_WINDOW_MS });
      if (n >= MAX_FAILURES) {
        failures.delete(id);
        const nowIso = new Date().toISOString();
        const lockedNow = await changeKeys((keys) => { const k = keys.find((x) => x.id === id); if (!k || k.lockedAt || k.revokedAt) return null; k.lockedAt = nowIso; return { ...k }; });
        if (lockedNow) void keyLocked(lockedNow, ip);
      }
      throw unauthorized();
    }

    const recent = (calls.get(id) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= RATE_PER_MINUTE) {
      calls.set(id, recent);
      throw fail(429, "rate_limited", `Too many requests: this key may make ${RATE_PER_MINUTE} a minute. Try again shortly.`, { "Retry-After": String(Math.max(1, Math.ceil((recent[0] + 60_000 - now) / 1000))) });
    }
    recent.push(now);
    calls.set(id, recent);

    const acting = (req.header("x-acting-user") ?? "").trim().toLowerCase();
    if (!acting || acting.length > 200 || !EMAIL_RE.test(acting)) throw fail(400, "acting_user_required", "Send X-Acting-User with the email of the person using the dashboard.");

    const need: Scope = req.method === "GET" || req.method === "HEAD" ? "users:read" : "users:write";
    if (!key.scopes.includes(need)) throw fail(403, "insufficient_scope", `This access key can't do that: it needs "${need}".`);

    // Remember when the key was last used (at most one write a minute).
    if ((lastUsedWrite.get(id) ?? 0) < Date.now() - 60_000) {
      lastUsedWrite.set(id, Date.now());
      const at = new Date().toISOString();
      void changeKeys((keys) => { const k = keys.find((x) => x.id === id); if (k) k.lastUsedAt = at; }).catch(() => undefined);
    }
    res.locals.adminApi = { key, acting } satisfies Caller;
  };
  app.use(P, (req: Request, res: Response, next: NextFunction) => { gate(req, res).then(() => next(), next); });

  app.get(`${P}/roles`, h(async (_req, res) => {
    res.json({ roles: ROLES.map((id) => ({ id, name: ROLE_LABELS[id], grantable: id !== "owner" })) });
  }));

  app.get(`${P}/users`, h(async (_req, res) => {
    res.json({ users: (await listUsers({ fresh: true })).map(toApiUser) });
  }));

  app.get(`${P}/users/:id`, h(async (req, res) => {
    const u = await getUser(String(req.params.id), { fresh: true });
    if (!u) throw fail(404, "not_found", "There is no user with that id.");
    res.json(toApiUser(u));
  }));

  app.post(`${P}/users`, h(async (req, res) => {
    const body = createSchema.parse(req.body ?? {});
    if (body.role === "owner") throw fail(403, "owner_protected", "The owner role can't be given through this API. An owner does that in the app.");
    const all = await listUsers({ fresh: true });
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    if (all.some((u) => same(u.notificationEmail ?? "", body.email) || same(u.username, body.email))) throw fail(409, "email_exists", "Someone with this email already has an account here.");
    const username = usernameFor(body.email, (name) => all.some((u) => same(u.username, name)));
    let user: UserRecord;
    try {
      // A long random password nobody is told: they sign in with single sign-on, or an owner sets a password in the app.
      user = await createUser(null, { username, displayName: body.name, password: randomBytes(32).toString("base64url"), role: body.role, notificationEmail: body.email });
    } catch (err) {
      if (err instanceof UserError && err.status === 409) throw fail(409, "email_exists", "Someone with this email already has an account here.");
      throw err;
    }
    audit({ ...onBehalf(req, res), action: "user.create", target: `user:${user.id}`, detail: `${user.username}: ${ROLE_LABELS[user.role]} ${via(res)}` });
    res.status(201).json(toApiUser(user));
  }));

  app.patch(`${P}/users/:id`, h(async (req, res) => {
    const patch = patchSchema.parse(req.body ?? {});
    const id = String(req.params.id);
    const target = await getUser(id, { fresh: true });
    if (!target) throw fail(404, "not_found", "There is no user with that id.");
    if (target.role === "owner") throw fail(403, "owner_protected", "An owner's account can't be changed through this API. An owner does that in the app.");
    if (patch.role === "owner") throw fail(403, "owner_protected", "The owner role can't be given through this API. An owner does that in the app.");
    const { before, after } = await updateUser(null, id, { displayName: patch.name, role: patch.role, active: patch.active }, {
      // Checked again at the moment of the change, in case they were made an owner in the app a moment ago.
      check: (current) => { if (current.role === "owner") throw fail(403, "owner_protected", "An owner's account can't be changed through this API. An owner does that in the app."); },
    });
    const changes: string[] = [];
    if (before.displayName !== after.displayName) changes.push("display name");
    if (before.role !== after.role) changes.push(`role ${before.role} → ${after.role}`);
    if (before.active !== after.active) changes.push(after.active ? "activated" : "deactivated, signed out everywhere");
    audit({ ...onBehalf(req, res), action: "user.update", target: `user:${after.id}`, detail: `${after.username}: ${changes.join("; ") || "no changes"} ${via(res)}` });
    res.json(toApiUser(after));
  }));

  // Nothing else exists here (and there is no delete).
  app.use(P, (_req: Request, _res: Response, next: NextFunction) => next(fail(404, "not_found", "Not found.")));
  app.use(P, (err: any, req: Request, res: Response, _next: NextFunction) => {
    // A request that never reached the gate (its body couldn't be read) still gets the private-network answer first.
    sendAdminApiError(err instanceof ApiError || !publicReason(req) ? err : fail(403, "private_network_only", "This API only answers on the private network (Tailscale), never through the public address."), res);
  });
}

// ── Owner screen: make, replace, unlock and remove keys ──────────────────────
// Session routes (registered with the other signed-in routes). Not in the
// access policy, so they need an owner or administrator; each then insists on
// an owner.
function owner(res: Response): UserRecord {
  const u = currentUser(res);
  if (!u) throw new UserError("Your session has expired. Please sign in again.", 401);
  if (u.role !== "owner") throw new UserError("Only an owner can manage access keys.", 403);
  return u;
}

/** The owner's own password again (rate limited like sign-in), so a borrowed session can't make a key. */
async function confirmPassword(req: Request, res: Response, user: UserRecord, password: unknown) {
  if (typeof password !== "string" || !password) throw new UserError("Enter your password to make or replace an access key.", 400);
  const ip = req.ip ?? "unknown";
  const acct = passwordKey({ userId: user.id });
  const blocked = loginThrottle(ip, res) ?? loginThrottle(acct, res);
  if (blocked) throw new UserError(blocked, 429);
  const fresh = await getUser(user.id, { fresh: true });
  const ok = !!fresh && password.length <= 200 && (await verifyHash(password, fresh.passwordHash));
  recordLogin(ip, ok);
  recordLogin(acct, ok);
  if (!ok) throw new UserError("Your password is incorrect.", 400);
}

export function registerAdminApiKeyRoutes(app: Express) {
  app.get("/api/integration-keys", h(async (_req, res) => {
    owner(res);
    res.json({ keys: (await readKeys()).map(toPublicKey), prefix: ADMIN_API_PREFIX });
  }));

  app.post("/api/integration-keys", h(async (req, res) => {
    const u = owner(res);
    const body = z.object({ name: z.string().trim().min(1, "Give the key a name.").max(60), readOnly: z.boolean().optional(), password: z.string().max(200).optional() }).parse(req.body ?? {});
    await confirmPassword(req, res, u, body.password);
    const id = randomBytes(6).toString("hex");
    const m = mint(id);
    const rec: KeyRecord = {
      id, name: body.name, scopes: body.readOnly ? ["users:read"] : ["users:read", "users:write"], salt: m.salt, hash: m.hash,
      createdAt: new Date().toISOString(), createdBy: u.username, rotatedAt: null, lastUsedAt: null, revokedAt: null, lockedAt: null,
    };
    await changeKeys((keys) => {
      if (keys.filter((k) => !k.revokedAt).length >= MAX_KEYS) throw new UserError(`There are already ${MAX_KEYS} access keys. Remove one first.`, 409);
      // Keep the list short: forget keys removed long ago.
      const old = keys.filter((k) => k.revokedAt).sort((a, b) => (a.revokedAt! < b.revokedAt! ? -1 : 1));
      while (keys.length >= MAX_KEYS * 3 && old.length) keys.splice(keys.indexOf(old.shift()!), 1);
      keys.push(rec);
    });
    audit({ ...actorOf(req, res), action: "integration.key-create", target: `key:${id}`, detail: `access key "${rec.name}" (${rec.scopes.includes("users:write") ? "can change users" : "read only"})` });
    res.json({ key: toPublicKey(rec), secret: m.token });
  }));

  app.post("/api/integration-keys/:id/rotate", h(async (req, res) => {
    const u = owner(res);
    const id = String(req.params.id);
    await confirmPassword(req, res, u, req.body?.password);
    const m = mint(id);
    const rec = await changeKeys((keys) => {
      const k = keys.find((x) => x.id === id);
      if (!k) throw new UserError("That access key no longer exists.", 404);
      if (k.revokedAt) throw new UserError("That access key was removed. Make a new one instead.", 409);
      k.salt = m.salt; k.hash = m.hash; k.rotatedAt = new Date().toISOString(); k.lockedAt = null;
      return { ...k };
    });
    failures.delete(id);
    audit({ ...actorOf(req, res), action: "integration.key-rotate", target: `key:${id}`, detail: `access key "${rec.name}" replaced; the old one stopped working` });
    res.json({ key: toPublicKey(rec), secret: m.token });
  }));

  app.post("/api/integration-keys/:id/unlock", h(async (req, res) => {
    owner(res);
    const id = String(req.params.id);
    const rec = await changeKeys((keys) => {
      const k = keys.find((x) => x.id === id);
      if (!k) throw new UserError("That access key no longer exists.", 404);
      k.lockedAt = null;
      return { ...k };
    });
    failures.delete(id);
    audit({ ...actorOf(req, res), action: "integration.key-unlock", target: `key:${id}`, detail: `access key "${rec.name}" unlocked` });
    res.json({ key: toPublicKey(rec) });
  }));

  app.post("/api/integration-keys/:id/revoke", h(async (req, res) => {
    owner(res);
    const id = String(req.params.id);
    const rec = await changeKeys((keys) => {
      const k = keys.find((x) => x.id === id);
      if (!k) throw new UserError("That access key no longer exists.", 404);
      k.revokedAt ??= new Date().toISOString();
      return { ...k };
    });
    audit({ ...actorOf(req, res), action: "integration.key-revoke", target: `key:${id}`, detail: `access key "${rec.name}" removed` });
    res.json({ key: toPublicKey(rec) });
  }));
}
