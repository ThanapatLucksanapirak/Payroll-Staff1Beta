// Admin API v1 (/api/admin/v1): lets the owner's dashboard list, add, change and
// switch off the people who can sign in here. Keys are made by an owner, shown
// once, stored hashed, and only accepted from the private network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-adminapi-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.APP_PASSWORD;
delete process.env.KIOSK_HOST;
delete process.env.ADMIN_API_ALLOW;
process.env.APP_HOST = "payroll.example.com";

const PI = "100.68.183.39"; // an address on the private network
const ACTING = "boss@example.com";
const P = "/api/admin/v1";

let port = 0;
let base = "";
let server: Server;
const jar: Record<string, string> = {};
let users: typeof import("../server/users");
let auditMod: typeof import("../server/audit");
let adminApi: typeof import("../server/adminApi");
let dbMod: typeof import("../server/db");
const sentEmails: { to: string[]; subject: string }[] = [];

interface Reply { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }
/** A raw request, so the Host header and the forwarding headers can be anything. */
function raw(method: string, url: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, ...(payload !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}), ...(opts.headers ?? {}) };
    const q = http.request({ host: "127.0.0.1", port, path: url, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let body: any = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = text; }
        resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers });
      });
    });
    q.on("error", reject);
    if (payload !== undefined) q.write(payload);
    q.end();
  });
}

interface ApiOpts { key?: string | null; from?: string | null; acting?: string | null; headers?: Record<string, string>; body?: unknown }
/** A call the way the dashboard makes it: from the private network, with a key and who is using the dashboard. */
function api(method: string, url: string, o: ApiOpts = {}) {
  const headers: Record<string, string> = {};
  if (o.key !== null && o.key !== undefined) headers.Authorization = `Bearer ${o.key}`;
  if (o.from !== null) headers["X-Forwarded-For"] = o.from ?? PI;
  if (o.acting !== null) headers["X-Acting-User"] = o.acting ?? ACTING;
  return raw(method, P + url, { headers: { ...headers, ...(o.headers ?? {}) }, body: o.body });
}

/** The app's own (cookie) API, as a signed-in person. */
function app(method: string, url: string, as?: string, body?: unknown) {
  return raw(method, url, { headers: { "X-Requested-With": "payroll", ...(as ? { Cookie: jar[as] ?? "" } : {}) }, body });
}
async function login(as: string, username: string, password: string) {
  const r = await app("POST", "/api/auth/login", undefined, { username, password });
  if (r.status === 200) jar[as] = String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0];
  return r;
}
async function newKey(name: string, opts: { readOnly?: boolean } = {}) {
  const r = await app("POST", "/api/integration-keys", "owner", { name, password: "owner password", ...opts });
  assert.equal(r.status, 200, r.text);
  return r.body as { key: { id: string; name: string; scopes: string[] }; secret: string };
}
const auditRows = async (q: Parameters<typeof auditMod.queryAudit>[0]) => { await auditMod.flushAudit(); return (await auditMod.queryAudit({ limit: 500, ...q })).entries; };
const isError = (r: Reply, status: number, code: string) => {
  assert.equal(r.status, status, r.text);
  assert.equal(r.body?.error?.code, code, r.text);
  assert.equal(typeof r.body.error.message, "string");
  assert.ok(r.body.error.message.length > 3);
};

let full = "";     // users:read + users:write
let readOnly = ""; // users:read

before(async () => {
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  dbMod = await import("../server/db");
  users = await import("../server/users");
  auditMod = await import("../server/audit");
  adminApi = await import("../server/adminApi");
  const email = await import("../server/email");
  await dbMod.initDatabase();
  await users.createUser(null, { username: "boss", displayName: "The Boss", password: "owner password", role: "owner", notificationEmail: "boss@example.com" });
  await users.createUser(null, { username: "adm", displayName: "Ada Admin", password: "admin password", role: "admin", notificationEmail: "ada@example.com" });
  await users.createUser(null, { username: "mgr", displayName: "Mo Manager", password: "manager password", role: "manager", notificationEmail: "mo@example.com" });
  await users.createUser(null, { username: "kim@example.com", displayName: "Kim", password: "viewer password", role: "viewer" });
  // Email on, with a stand-in sender, so "the owner is told" can be checked.
  await email.saveEmailConfig({ ...(await email.getEmailConfig()), enabled: true, provider: "smtp", host: "smtp.example.com", fromAddress: "payroll@example.com" });
  email.setEmailSenderForTests(async (_cfg, msg) => { sentEmails.push({ to: msg.to, subject: msg.subject }); });
  const a = express();
  a.set("trust proxy", "loopback"); // as in production (server/index.ts)
  a.use(express.json({ limit: "1mb" }));
  routes.registerRoutes(a);
  server = createServer(a);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  assert.equal((await login("owner", "boss", "owner password")).status, 200);
  assert.equal((await login("admin", "adm", "admin password")).status, 200);
  assert.equal((await login("mgr", "mgr", "manager password")).status, 200);
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  dbMod.closeDatabase();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the database file open a moment longer */ }
});

test("only an owner can make a key; it is shown once and stored hashed", async () => {
  assert.equal((await app("GET", "/api/integration-keys", "admin")).status, 403);
  assert.equal((await app("POST", "/api/integration-keys", "admin", { name: "x", password: "admin password" })).status, 403);
  assert.equal((await app("GET", "/api/integration-keys", "mgr")).status, 403);
  assert.equal((await app("GET", "/api/integration-keys")).status, 401);
  // The owner's password is asked again, so a borrowed session can't make one.
  assert.equal((await app("POST", "/api/integration-keys", "owner", { name: "Mission Control" })).status, 400);
  assert.equal((await app("POST", "/api/integration-keys", "owner", { name: "Mission Control", password: "wrong" })).status, 400);

  const made = await newKey("Mission Control");
  full = made.secret;
  assert.match(full, /^pak_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(made.key.scopes, ["users:read", "users:write"]);
  const ro = await newKey("Read only", { readOnly: true });
  readOnly = ro.secret;
  assert.deepEqual(ro.key.scopes, ["users:read"]);

  const list = await app("GET", "/api/integration-keys", "owner");
  assert.equal(list.status, 200);
  assert.equal(list.body.keys.length, 2);
  const secretPart = full.split("_").slice(2).join("_");
  assert.ok(!list.text.includes(secretPart), "the list never shows a key again");
  assert.doesNotMatch(list.text, /"(hash|salt|secret)"/);

  // In the database: a salted hash, never the key.
  const stored = await (await dbMod.db()).getSetting(adminApi.KEYS_SETTING);
  assert.ok(stored && !stored.includes(secretPart));
  const rec = JSON.parse(stored!).find((k: any) => k.id === made.key.id);
  assert.match(rec.hash, /^[a-f0-9]{64}$/);
  assert.ok(rec.salt.length >= 16);

  // Keys aren't in a downloaded backup either (a restore can't bring back a revoked one).
  const backup = await app("GET", "/api/backup?secrets=1", "owner");
  assert.equal(backup.status, 200);
  assert.ok(!backup.body.settings.some((s: any) => s.key === adminApi.KEYS_SETTING));

  const rows = await auditRows({ action: "integration.key-create" });
  assert.ok(rows.some((e) => /Mission Control/.test(e.detail) && /boss/.test(e.userName)));
  assert.ok(!JSON.stringify(rows).includes(secretPart), "never logged");
});

test("no key, a wrong key or a made-up key is 401", async () => {
  isError(await api("GET", "/users", { key: null }), 401, "unauthorized");
  isError(await api("GET", "/users", { key: "not-a-key" }), 401, "unauthorized");
  isError(await api("GET", "/users", { key: `pak_${"0".repeat(12)}_${"A".repeat(43)}` }), 401, "unauthorized");
  const id = full.split("_")[1];
  isError(await api("GET", "/users", { key: `pak_${id}_${"B".repeat(43)}` }), 401, "unauthorized");
  // The admin session cookie is not a key, and a key is not a session.
  assert.equal((await raw("GET", `${P}/users`, { headers: { Cookie: jar.owner, "X-Forwarded-For": PI, "X-Acting-User": ACTING } })).status, 401);
  assert.equal((await raw("GET", "/api/users", { headers: { Authorization: `Bearer ${full}`, "X-Requested-With": "payroll" } })).status, 401);
  assert.equal((await api("GET", "/users", { key: full })).status, 200, "the real key still works");
});

test("a key that arrives through the public hostname is refused, even when it is right", async () => {
  // Through the Cloudflare tunnel: its headers are there, and the caller's address is public.
  isError(await api("GET", "/users", { key: full, headers: { "Cf-Ray": "8a1b2c3d4e5f-EWR" } }), 403, "private_network_only");
  isError(await api("GET", "/users", { key: full, headers: { "Cf-Connecting-IP": PI } }), 403, "private_network_only");
  isError(await api("GET", "/users", { key: full, from: "203.0.113.9" }), 403, "private_network_only");
  // A caller pretending to be the dashboard: the tunnel adds the real address last, and that one counts.
  isError(await api("GET", "/users", { key: full, from: `${PI}, 203.0.113.9` }), 403, "private_network_only");
  // The public hostnames themselves.
  isError(await api("GET", "/users", { key: full, headers: { Host: "payroll.example.com" } }), 403, "private_network_only");
  process.env.KIOSK_HOST = "clock.example.com";
  try {
    assert.equal((await api("GET", "/users", { key: full, headers: { Host: "clock.example.com" } })).status, 404, "the kiosk hostname has no admin API at all");
  } finally { delete process.env.KIOSK_HOST; }
  // Straight from this machine with no forwarding (how the tunnel connects): not the private network.
  isError(await api("GET", "/users", { key: full, from: null }), 403, "private_network_only");
  // Refused before the key is looked at: none of that counted against the key.
  assert.equal((await api("GET", "/users", { key: full })).status, 200);
  // Tailscale's IPv6 range is the private network too.
  assert.equal((await api("GET", "/users", { key: full, from: "fd7a:115c:a1e0::1234" })).status, 200);
});

test("every call says who is using the dashboard", async () => {
  isError(await api("GET", "/users", { key: full, acting: null }), 400, "acting_user_required");
  isError(await api("GET", "/users", { key: full, acting: "not an email" }), 400, "acting_user_required");
});

test("roles: everything but owner can be given", async () => {
  const r = await api("GET", "/roles", { key: readOnly });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.roles.find((x: any) => x.id === "owner"), { id: "owner", name: "Owner", grantable: false });
  assert.deepEqual(r.body.roles.filter((x: any) => x.grantable).map((x: any) => x.id).sort(), ["accountant", "admin", "manager", "viewer"]);
  assert.match(String(r.headers["cache-control"]), /no-store/);
});

const USER_KEYS = ["active", "createdAt", "email", "id", "lastSeenAt", "name", "role"];
const SECRET_WORDS = /passwordHash|password|scrypt\$|twoFactor|secret|recovery|sessionVersion|pendingSecret|emailCode|salt|hash|token/i;

test("listing and reading people never returns a secret", async () => {
  // Give someone two-factor state so there is something to leak.
  const tf = await import("../server/twofactor");
  const adm = (await users.findUserByName("adm"))!;
  const { secret } = await tf.beginEnrollment(adm.id);
  await tf.confirmEnrollment(adm.id, tf.totp(secret));

  const r = await api("GET", "/users", { key: readOnly });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.users.length, 4);
  for (const u of r.body.users) assert.deepEqual(Object.keys(u).sort(), USER_KEYS, JSON.stringify(u));
  assert.doesNotMatch(r.text, SECRET_WORDS);
  assert.ok(!r.text.includes(secret));
  const boss = r.body.users.find((u: any) => u.email === "boss@example.com");
  assert.deepEqual({ name: boss.name, role: boss.role, active: boss.active }, { name: "The Boss", role: "owner", active: true });
  assert.ok(!Number.isNaN(Date.parse(boss.createdAt)));
  assert.ok(boss.lastSeenAt === null || !Number.isNaN(Date.parse(boss.lastSeenAt)));
  // A username that is an email is the email when no notification email is set.
  assert.ok(r.body.users.some((u: any) => u.email === "kim@example.com" && u.name === "Kim"));

  const one = await api("GET", `/users/${adm.id}`, { key: readOnly });
  assert.equal(one.status, 200);
  assert.deepEqual(Object.keys(one.body).sort(), USER_KEYS);
  assert.equal(one.body.email, "ada@example.com");
  assert.doesNotMatch(one.text, SECRET_WORDS);
  isError(await api("GET", "/users/u_nope", { key: readOnly }), 404, "not_found");
});

test("a read-only key can't write", async () => {
  const mgr = (await users.findUserByName("mgr"))!;
  isError(await api("POST", "/users", { key: readOnly, body: { email: "new@example.com", name: "New", role: "viewer" } }), 403, "insufficient_scope");
  isError(await api("PATCH", `/users/${mgr.id}`, { key: readOnly, body: { active: false } }), 403, "insufficient_scope");
  assert.equal((await users.getUser(mgr.id, { fresh: true }))!.active, true);
  assert.equal((await users.findActiveUserByEmail("new@example.com")).user, null);
});

test("adding someone: 201, they exist here with that role, and it is in the activity log", async () => {
  const r = await api("POST", "/users", { key: full, acting: "boss@example.com", body: { email: "Pat@Example.com", name: "Pat Lee", role: "manager" } });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(Object.keys(r.body).sort(), USER_KEYS);
  assert.deepEqual({ email: r.body.email, name: r.body.name, role: r.body.role, active: r.body.active, lastSeenAt: r.body.lastSeenAt }, { email: "pat@example.com", name: "Pat Lee", role: "manager", active: true, lastSeenAt: null });
  assert.doesNotMatch(r.text, SECRET_WORDS);
  const rec = (await users.getUser(r.body.id, { fresh: true }))!;
  assert.equal(rec.notificationEmail, "pat@example.com");
  assert.match(rec.passwordHash, /^scrypt\$/, "a random password nobody knows: they sign in with single sign-on, or an owner sets one");
  assert.equal((await users.findActiveUserByEmail("pat@example.com")).user?.id, rec.id, "single sign-on finds them by this email");
  assert.equal((await login("pat", "pat@example.com", "")).status, 400);
  assert.equal((await login("pat", "pat@example.com", "Pat Lee")).status, 401);

  isError(await api("POST", "/users", { key: full, body: { email: "pat@example.com", name: "Pat Again", role: "viewer" } }), 409, "email_exists");
  isError(await api("POST", "/users", { key: full, body: { email: "kim@example.com", name: "Kim Again", role: "viewer" } }), 409, "email_exists");
  isError(await api("POST", "/users", { key: full, body: { email: "nope", name: "X", role: "viewer" } }), 400, "invalid_request");
  isError(await api("POST", "/users", { key: full, body: { email: "x@example.com", name: "X", role: "janitor" } }), 400, "invalid_request");
  isError(await api("POST", "/users", { key: full, body: { email: "x@example.com", name: "X" } }), 400, "invalid_request");
  isError(await api("POST", "/users", { key: full, body: "{not json" }), 400, "invalid_request");
  // An address that can't be a sign-in username as it is still works.
  const plus = await api("POST", "/users", { key: full, body: { email: "sam+payroll@example.com", name: "Sam", role: "viewer" } });
  assert.equal(plus.status, 201, plus.text);
  assert.equal(plus.body.email, "sam+payroll@example.com");

  const rows = await auditRows({ action: "user.create" });
  const row = rows.find((e) => e.target === `user:${rec.id}`);
  assert.ok(row, JSON.stringify(rows.slice(0, 3)));
  assert.equal(row!.userName, "Mission Control on behalf of boss@example.com");
  assert.equal(row!.userId, null);
  assert.match(row!.detail, /Manager/);
  assert.match(row!.detail, /key "Mission Control"/);
});

test("the owner role can't be given, changed or switched off through this API", async () => {
  const boss = (await users.findUserByName("boss"))!;
  const mgr = (await users.findUserByName("mgr"))!;
  isError(await api("POST", "/users", { key: full, body: { email: "o2@example.com", name: "Second Owner", role: "owner" } }), 403, "owner_protected");
  isError(await api("PATCH", `/users/${mgr.id}`, { key: full, body: { role: "owner" } }), 403, "owner_protected");
  isError(await api("PATCH", `/users/${boss.id}`, { key: full, body: { active: false } }), 403, "owner_protected");
  isError(await api("PATCH", `/users/${boss.id}`, { key: full, body: { role: "viewer" } }), 403, "owner_protected");
  isError(await api("PATCH", `/users/${boss.id}`, { key: full, body: { name: "Renamed" } }), 403, "owner_protected");
  const after = (await users.getUser(boss.id, { fresh: true }))!;
  assert.deepEqual({ role: after.role, active: after.active, name: after.displayName }, { role: "owner", active: true, name: "The Boss" });
  assert.equal((await users.getUser(mgr.id, { fresh: true }))!.role, "manager");
  assert.equal((await users.listUsers({ fresh: true })).filter((u) => u.role === "owner").length, 1);
  assert.equal((await app("GET", "/api/auth/me", "owner")).status, 200, "the owner is still signed in");
});

test("changing someone: name and role; switching off signs them out everywhere; no delete", async () => {
  const mgr = (await users.findUserByName("mgr"))!;
  assert.equal((await app("GET", "/api/auth/me", "mgr")).status, 200, "signed in before");

  const renamed = await api("PATCH", `/users/${mgr.id}`, { key: full, acting: "ada@example.com", body: { name: "Mo M.", role: "viewer" } });
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual({ name: renamed.body.name, role: renamed.body.role, active: renamed.body.active }, { name: "Mo M.", role: "viewer", active: true });
  assert.equal((await app("GET", "/api/auth/me", "mgr")).body.role, "viewer", "a role change applies to the open session");

  const off = await api("PATCH", `/users/${mgr.id}`, { key: full, acting: "ada@example.com", body: { active: false } });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.body.active, false);
  assert.equal((await app("GET", "/api/auth/me", "mgr")).status, 401, "their session is gone");
  assert.equal((await login("mgr2", "mgr", "manager password")).status, 401, "and they can't sign in");
  assert.equal((await users.findActiveUserByEmail("mo@example.com")).user, null, "nor with single sign-on");

  // Switched back on: the old session stays dead.
  const on = await api("PATCH", `/users/${mgr.id}`, { key: full, body: { active: true } });
  assert.equal(on.body.active, true);
  assert.equal((await app("GET", "/api/auth/me", "mgr")).status, 401);

  isError(await api("PATCH", `/users/${mgr.id}`, { key: full, body: { email: "other@example.com" } }), 400, "invalid_request");
  isError(await api("PATCH", `/users/${mgr.id}`, { key: full, body: {} }), 400, "invalid_request");
  isError(await api("PATCH", "/users/u_nope", { key: full, body: { active: false } }), 404, "not_found");

  // Leaving is "switch off", never delete: history stays.
  const del = await api("DELETE", `/users/${mgr.id}`, { key: full });
  assert.ok(del.status === 404 || del.status === 405, String(del.status));
  assert.ok(del.body?.error?.code);
  assert.ok(await users.getUser(mgr.id, { fresh: true }));

  const rows = await auditRows({ action: "user.update" });
  const mine = rows.filter((e) => e.target === `user:${mgr.id}` && e.userName === "Mission Control on behalf of ada@example.com");
  assert.ok(mine.some((e) => /deactivated/.test(e.detail)), JSON.stringify(mine));
  assert.ok(mine.some((e) => /role manager → viewer/.test(e.detail)), JSON.stringify(mine));
});

test("anything else under /api/admin/v1 is a plain 404 in the same shape", async () => {
  isError(await api("GET", "/employees", { key: full }), 404, "not_found");
  isError(await api("GET", "/users/x/y", { key: full }), 404, "not_found");
  isError(await api("PUT", "/users", { key: full, body: {} }), 404, "not_found");
});

test("60 calls a minute per key, then 429 until the minute passes", async () => {
  const k = (await newKey("Busy")).secret;
  const t0 = Date.now();
  adminApi.setClockForTests(() => t0);
  try {
    for (let i = 0; i < 60; i++) assert.equal((await api("GET", "/roles", { key: k })).status, 200, `call ${i + 1}`);
    const over = await api("GET", "/roles", { key: k });
    isError(over, 429, "rate_limited");
    assert.ok(Number(over.headers["retry-after"]) >= 1);
    assert.equal((await api("GET", "/roles", { key: full })).status, 200, "other keys are not slowed");
    adminApi.setClockForTests(() => t0 + 61_000);
    assert.equal((await api("GET", "/roles", { key: k })).status, 200);
  } finally {
    adminApi.setClockForTests(null);
  }
});

test("10 wrong tries in 15 minutes lock the key; the owner is told and can unlock or replace it", async () => {
  const made = await newKey("Guessed");
  const id = made.key.id;
  const wrong = `pak_${id}_${"C".repeat(43)}`;
  sentEmails.length = 0;
  for (let i = 0; i < 9; i++) isError(await api("GET", "/users", { key: wrong, from: `100.100.0.${i + 1}` }), 401, "unauthorized");
  assert.equal((await api("GET", "/users", { key: made.secret })).status, 200, "nine wrong tries: still fine");
  isError(await api("GET", "/users", { key: wrong, from: "100.100.0.10" }), 401, "unauthorized");
  isError(await api("GET", "/users", { key: made.secret }), 401, "key_locked");

  const list = await app("GET", "/api/integration-keys", "owner");
  assert.equal(list.body.keys.find((k: any) => k.id === id).status, "locked");
  const rows = await auditRows({ action: "integration.key-locked" });
  assert.ok(rows.some((e) => /Guessed/.test(e.detail)));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sentEmails.some((m) => m.to.includes("boss@example.com") && /locked/i.test(m.subject)), JSON.stringify(sentEmails));

  assert.equal((await app("POST", `/api/integration-keys/${id}/unlock`, "admin")).status, 403);
  assert.equal((await app("POST", `/api/integration-keys/${id}/unlock`, "owner")).status, 200);
  assert.equal((await api("GET", "/users", { key: made.secret })).status, 200);
});

test("replace gives a new key and ends the old one; remove ends it for good", async () => {
  const made = await newKey("Rotating");
  const id = made.key.id;
  assert.equal((await app("POST", `/api/integration-keys/${id}/rotate`, "owner", {})).status, 400, "password asked again");
  const rot = await app("POST", `/api/integration-keys/${id}/rotate`, "owner", { password: "owner password" });
  assert.equal(rot.status, 200, rot.text);
  assert.notEqual(rot.body.secret, made.secret);
  assert.equal(rot.body.key.id, id);
  isError(await api("GET", "/users", { key: made.secret }), 401, "unauthorized");
  assert.equal((await api("GET", "/users", { key: rot.body.secret })).status, 200);

  assert.equal((await app("POST", `/api/integration-keys/${id}/revoke`, "admin")).status, 403);
  assert.equal((await app("POST", `/api/integration-keys/${id}/revoke`, "owner")).status, 200);
  isError(await api("GET", "/users", { key: rot.body.secret }), 401, "unauthorized");
  const list = await app("GET", "/api/integration-keys", "owner");
  assert.equal(list.body.keys.find((k: any) => k.id === id).status, "removed");
  assert.equal((await app("POST", `/api/integration-keys/${id}/rotate`, "owner", { password: "owner password" })).status, 409, "a removed key can't be brought back");
  assert.equal((await app("POST", "/api/integration-keys/nope/revoke", "owner")).status, 404);
});

test("health stays separate and open; the app's own user API is unchanged", async () => {
  const h = await raw("GET", "/api/health");
  assert.equal(h.status, 200);
  assert.equal(h.body.ok, true);
  const list = await app("GET", "/api/users", "owner");
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body));
  assert.ok(list.body.some((u: any) => u.username === "boss"));
  void base;
});
