// Live updates (/api/live) follow the account's current access: an open stream
// ends when someone's role, locations or active state changes, when they're
// deleted or signed out everywhere, and the next one uses their new access.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-live-access-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.APP_PASSWORD;
delete process.env.KIOSK_HOST;
delete process.env.ADMIN_API_ALLOW;
process.env.APP_HOST = "payroll.example.com";

let base = "";
let server: Server;
let owner = "";
let site1 = "";
let site2 = "";
let made = 0;
let live: typeof import("../server/live");

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + url, { method, headers: { "X-Requested-With": "payroll", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
}
const O = (method: string, url: string, body?: unknown) => call(method, url, body, { Cookie: owner });

/** A new manager who may only see `siteIds`, signed in. */
async function manager(siteIds: string[]) {
  const username = `mgr${++made}`;
  const r = await O("POST", "/api/users", { username, password: "long password 1", role: "manager", siteIds, displayName: username });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = await call("POST", "/api/auth/login", { username, password: "long password 1" });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  return { id: r.body.id as string, cookie: s.cookie };
}
const ticketFor = async (cookie: string) => encodeURIComponent((await call("POST", "/api/live/ticket", {}, { Cookie: cookie })).body.ticket);

interface Stream { status: number; events: any[]; ended: boolean; close: () => void }
const streams: Stream[] = [];
/** Open the stream (with a ticket, or the session cookie) and collect its events. */
function open(auth: { ticket?: string; cookie?: string }): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/live${auth.ticket ? `?ticket=${auth.ticket}` : ""}`, { headers: auth.cookie ? { Cookie: auth.cookie } : {} }, (res) => {
      const s: Stream = { status: res.statusCode!, events: [], ended: false, close: () => req.destroy() };
      streams.push(s);
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        buf += c;
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const data = /^data: (.*)$/m.exec(buf.slice(0, i))?.[1];
          buf = buf.slice(i + 2);
          if (data) { s.events.push(JSON.parse(data)); if (s.events.length === 1) resolve(s); }
        }
      });
      res.on("close", () => { s.ended = true; });
      if (res.statusCode !== 200) resolve(s);
    });
    req.on("error", (e) => { if (!req.destroyed) reject(e); });
  });
}
const settle = () => new Promise((r) => setTimeout(r, 80));
/** Which of these locations' events (and location-free ones, "") reach the stream. */
async function sees(s: Stream): Promise<string[]> {
  const from = s.events.length;
  for (const siteId of [site1, site2, undefined]) live.broadcast({ type: "timeclock", ...(siteId ? { siteId } : {}) });
  await settle();
  return s.events.slice(from).map((e) => (e.siteId === site1 ? "one" : e.siteId === site2 ? "two" : ""));
}

before(async () => {
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  const { initDatabase } = await import("../server/db");
  live = await import("../server/live");
  await initDatabase();
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(express.json({ limit: "1mb" }));
  routes.registerRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const code = (await import("../server/auth")).getSetupCode();
  owner = (await call("POST", "/api/auth/setup", { username: "owner", password: "correct horse", setupCode: code })).cookie;
  site1 = (await O("GET", "/api/bootstrap")).body.sites[0].id;
  site2 = (await O("POST", "/api/sites", { name: "Uptown" })).body.id;
});
afterEach(() => { for (const s of streams.splice(0)) s.close(); });
after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the database file open a moment longer */ }
});

test("changing someone's locations ends their streams, and the next one follows the new locations", async () => {
  const m = await manager([site1]);
  const byTicket = await open({ ticket: await ticketFor(m.cookie) });
  const byCookie = await open({ cookie: m.cookie });
  const other = await open({ cookie: owner });
  assert.deepEqual(await sees(byTicket), ["one"]);
  assert.equal((await O("PATCH", `/api/users/${m.id}`, { siteIds: [site2] })).status, 200);
  await settle();
  assert.deepEqual([byTicket.ended, byCookie.ended], [true, true], "both ended");
  assert.equal(other.ended, false, "nobody else's");
  assert.deepEqual(await sees(await open({ ticket: await ticketFor(m.cookie) })), ["two"], "carries on with the new location");
});

test("a ticket gives the access the person has when they connect, not when it was made", async () => {
  const m = await manager([site1]);
  const old = await ticketFor(m.cookie);
  await O("PATCH", `/api/users/${m.id}`, { siteIds: [site2] });
  assert.deepEqual(await sees(await open({ ticket: old })), ["two"]);
  const beforeOff = await ticketFor(m.cookie);
  await O("PATCH", `/api/users/${m.id}`, { active: false });
  assert.equal((await open({ ticket: beforeOff })).status, 401);
  const n = await manager([site1]);
  const beforeSignOut = await ticketFor(n.cookie);
  await call("POST", "/api/auth/logout-all", {}, { Cookie: n.cookie });
  assert.equal((await open({ ticket: beforeSignOut })).status, 401);
});

test("a role change, deactivating, deleting and signing out everywhere each end the stream; a new name doesn't", async () => {
  const changes: [string, boolean, (m: { id: string; cookie: string }) => Promise<{ status: number }>][] = [
    ["new name", false, (m) => O("PATCH", `/api/users/${m.id}`, { displayName: "New name" })],
    ["role", true, (m) => O("PATCH", `/api/users/${m.id}`, { role: "viewer" })],
    ["deactivated", true, (m) => O("PATCH", `/api/users/${m.id}`, { active: false })],
    ["deleted", true, (m) => O("DELETE", `/api/users/${m.id}`)],
    ["signed out everywhere", true, (m) => call("POST", "/api/auth/logout-all", {}, { Cookie: m.cookie })],
    ["signed out by an admin", true, (m) => O("POST", `/api/users/${m.id}/logout-all`)],
  ];
  for (const [name, ends, change] of changes) {
    const m = await manager([site1]);
    const s = await open({ ticket: await ticketFor(m.cookie) });
    assert.equal((await change(m)).status, 200, name);
    await settle();
    assert.equal(s.ended, ends, name);
  }
});

test("changes made with an admin access key end the stream too", async () => {
  const key = await O("POST", "/api/integration-keys", { name: "Dashboard", password: "correct horse" });
  assert.equal(key.status, 200, JSON.stringify(key.body));
  for (const change of [{ role: "viewer" }, { active: false }]) {
    const m = await manager([site1]);
    const s = await open({ ticket: await ticketFor(m.cookie) });
    const r = await call("PATCH", `/api/admin/v1/users/${m.id}`, change, { Authorization: `Bearer ${key.body.secret}`, "X-Forwarded-For": "100.68.183.39", "X-Acting-User": "boss@example.com" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await settle();
    assert.equal(s.ended, true, JSON.stringify(change));
  }
});

test("accountants get no stream, by ticket or by session", async () => {
  const m = await manager([site1]);
  const ticket = await ticketFor(m.cookie);
  const s = await open({ ticket: await ticketFor(m.cookie) });
  assert.equal((await O("PATCH", `/api/users/${m.id}`, { role: "accountant" })).status, 200);
  await settle();
  assert.equal(s.ended, true);
  assert.equal((await open({ ticket })).status, 403, "a ticket from before");
  assert.equal((await open({ cookie: m.cookie })).status, 403);
  assert.equal((await call("POST", "/api/live/ticket", {}, { Cookie: m.cookie })).status, 403);
});

test("events without a location only reach people who see every location", async () => {
  const m = await manager([site1]);
  assert.deepEqual(await sees(await open({ cookie: m.cookie })), ["one"]);
  assert.deepEqual(await sees(await open({ cookie: owner })), ["one", "two", ""]);
});

test("an account changed outside the app (command line, restore) is noticed at the next check", async () => {
  const { USERS_KEY, invalidateUsersCache } = await import("../server/users");
  const store = await (await import("../server/db")).db();
  const m = await manager([site1]);
  const s = await open({ cookie: m.cookie });
  const kept = await open({ cookie: owner });
  await live.checkLiveAccess();
  await settle();
  assert.equal(s.ended, false, "nothing changed yet");
  const list = JSON.parse((await store.getSetting(USERS_KEY))!);
  list.find((u: any) => u.id === m.id).siteIds = [site2];
  await store.setSetting(USERS_KEY, JSON.stringify(list));
  invalidateUsersCache();
  await live.checkLiveAccess();
  await settle();
  assert.deepEqual([s.ended, kept.ended], [true, false]);
});
