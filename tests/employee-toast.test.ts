// Toast as an employee sync provider: connection, sign-in limits, import and
// publish where Toast's API allows it. Toast is stubbed; writes are recorded.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-employee-toast-"));
let base = "";
let server: Server;
let admin = "";
let siteId = "";
const GUID = "1b2c3d4e-0000-4000-8000-123456789abc";
const HOST = "https://ws-api.toasttab.com";

type TE = { guid: string; firstName: string; lastName: string; chosenName?: string; email?: string; phoneNumber?: string; phoneNumberCountryCode?: string; deleted?: boolean };
let staff: TE[] = [];
let logins = 0;
let n = 0;
let mode: "ok" | "read-only" | "lose-create" = "ok";
const writes: { method: string; path: string; body: any }[] = [];
const realFetch = globalThis.fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
async function stubToast(url: string, init?: RequestInit): Promise<Response | null> {
  if (!url.startsWith(HOST)) return null;
  const p = url.slice(HOST.length);
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (p === "/authentication/v1/authentication/login") {
    logins++;
    if (body.clientSecret !== "secret-ok") return json({ message: "bad credentials" }, 401);
    return json({ token: { accessToken: `tok${logins}`, expiresIn: 86400 } });
  }
  assert.equal(headers.get("Toast-Restaurant-External-ID"), GUID);
  assert.match(headers.get("Authorization") ?? "", /^Bearer tok/);
  if (method !== "GET") writes.push({ method, path: p, body });
  if (mode === "read-only" && method !== "GET") return json({ message: "Access denied: missing scope labor.employees:write" }, 403);
  if (p === "/labor/v1/employees" && method === "GET") return json(staff);
  if (p === "/labor/v1/employees" && method === "POST") {
    const e: TE = { guid: `g-new-${++n}`, firstName: body.firstName, lastName: body.lastName, email: body.email, phoneNumber: body.phoneNumber, phoneNumberCountryCode: body.phoneNumberCountryCode };
    staff.push(e);
    if (mode === "lose-create") return new Response("gateway timeout", { status: 504 });
    return json(e);
  }
  const m = p.match(/^\/labor\/v1\/employees\/([^/]+)(\/unarchive)?$/);
  if (m) {
    const e = staff.find((x) => x.guid === decodeURIComponent(m[1]));
    if (!e) return json({ message: "not found" }, 404);
    if (method === "PATCH") { Object.assign(e, { firstName: body.firstName ?? e.firstName, lastName: body.lastName ?? e.lastName }); return json(e); }
    if (method === "DELETE") { e.deleted = true; return json(e); }
    if (method === "PUT" && m[2]) { e.deleted = false; return json(e); }
    return json(e);
  }
  return json({ message: `no route ${p}` }, 404);
}

async function call(method: string, url: string, body?: unknown) {
  const hs: Record<string, string> = { Cookie: admin, "X-Requested-With": "payroll" };
  if (body !== undefined) hs["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers: hs, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const S = () => `/api/sites/${siteId}`;
const preview = async () => { const r = await call("POST", `${S()}/employee-sync/toast/preview`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const apply = (items: unknown[]) => call("POST", `${S()}/employee-sync/toast/apply`, { items });
const publish = (items: unknown[]) => call("POST", `${S()}/employee-sync/toast/publish`, { items });
const employees = async () => (await call("GET", `${S()}/employees`)).body as any[];
const emp = async (name: string) => (await employees()).find((e) => e.name === name);
const rowOf = (pv: any, employeeId: string) => pv.items.find((i: any) => i.employeeId === employeeId);
const te = (guid: string) => staff.find((x) => x.guid === guid)!;

before(async () => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => (await stubToast(String(input?.url ?? input), init)) ?? realFetch(input, init)) as typeof fetch;
  process.env.DATA_DIR = dir;
  process.env.BACKUPS = "off";
  delete process.env.SETUP_CODE;
  delete process.env.SUPABASE_URL;
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  await (await import("../server/db")).initDatabase();
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  routes.registerRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const code = (await import("../server/auth")).getSetupCode();
  const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "payroll" }, body: JSON.stringify({ username: "owner", password: "correct horse", setupCode: code }) });
  admin = (setup.headers.get("set-cookie") ?? "").split(";")[0];
  siteId = (await call("GET", "/api/bootstrap")).body.sites[0].id;
});
after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  (await import("../server/db")).closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Toast connection", () => {
  test("bad details are refused and nothing is saved", async () => {
    assert.equal((await call("PUT", `${S()}/toast`, { clientId: "client-1", clientSecret: "secret-ok", restaurantGuid: "nope" })).status, 400);
    assert.equal((await call("PUT", `${S()}/toast`, { clientId: "client-1", clientSecret: "secret-ok", restaurantGuid: GUID, host: "evil.example.com" })).status, 400);
    const r = await call("PUT", `${S()}/toast`, { clientId: "client-1", clientSecret: "wrong", restaurantGuid: GUID });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /rejected the API credentials/);
    assert.equal((await call("GET", `${S()}/toast`)).body.connected, false);
  });

  test("connect checks the details and never shows the secret again", async () => {
    staff = [
      { guid: "g-ana", firstName: "Ana", lastName: "Ruiz", email: "ana@x.com", phoneNumber: "5550001111", phoneNumberCountryCode: "1" },
      { guid: "g-bo", firstName: "Bo", lastName: "Gone", deleted: true },
      { guid: "g-cy", firstName: "Cy", lastName: "Cook" },
    ];
    const r = await call("PUT", `${S()}/toast`, { clientId: "client-1", clientSecret: "secret-ok", restaurantGuid: GUID });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.employees, 2);
    const g = await call("GET", `${S()}/toast`);
    assert.equal(g.body.connected, true);
    assert.ok(!JSON.stringify(g.body).includes("secret-ok"));
    const st = await call("GET", `${S()}/employee-sync`);
    assert.ok(st.body.providers.find((p: any) => p.provider === "toast").ready);
  });

  test("one sign-in is reused (Toast allows 2 an hour)", async () => {
    const before = logins;
    await preview(); await preview(); await preview();
    assert.equal(logins, before, "the saved token is reused");
    const { isSecretSetting } = await import("../server/offsite");
    assert.ok(isSecretSetting(`toast:${siteId}`) && isSecretSetting(`toast_token:${siteId}`), "never in offsite copies");
  });
});

describe("Toast import and publish", () => {
  test("import: archived people come in as inactive, phone gets its country code", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Cy Cook" })).status, 200);
    const pv = await preview();
    const ana = pv.items.find((i: any) => i.key === "r:g-ana"), bo = pv.items.find((i: any) => i.key === "r:g-bo"), cy = pv.items.find((i: any) => i.key === "r:g-cy");
    assert.equal(ana.kind, "new"); assert.equal(ana.remote.phone, "+15550001111");
    assert.equal(bo.remote.active, false);
    assert.equal(cy.kind, "match");
    const r = await apply([{ key: ana.key, fingerprint: ana.fingerprint, action: "create" }, { key: cy.key, fingerprint: cy.fingerprint, action: "link" }]);
    assert.ok(r.body.results.every((x: any) => x.ok), JSON.stringify(r.body));
    assert.deepEqual((await emp("Ana Ruiz")).linked, ["toast"]);
    assert.equal(writes.length, 0, "import never writes to Toast");
  });

  test("publish: names and status go out; email and phone are refused with a clear reason", async () => {
    const ana = await emp("Ana Ruiz");
    assert.equal((await call("PUT", `${S()}/employees/${ana.id}`, { name: "Ana Ruiz Diaz", email: "ana.new@x.com" })).status, 200);
    let row = rowOf(await preview(), ana.id);
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    assert.match(r.body.results[0].message, /doesn't let apps change the email/);
    assert.equal(writes.length, 0);
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["name"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.deepEqual(writes[0], { method: "PATCH", path: "/labor/v1/employees/g-ana", body: { firstName: "Ana", lastName: "Ruiz Diaz" } });
    const cy = await emp("Cy Cook");
    assert.equal((await call("PUT", `${S()}/employees/${cy.id}`, { active: false })).status, 200);
    row = rowOf(await preview(), cy.id);
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["active"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal(te("g-cy").deleted, true);
  });

  test("read-only Toast access stops the run with one message", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Dee New" })).status, 200);
    const row = rowOf(await preview(), (await emp("Dee New")).id);
    mode = "read-only";
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    mode = "ok";
    assert.match(r.body.stopped, /labor\.employees:write/);
    assert.equal(staff.filter((x) => x.firstName === "Dee").length, 0);
  });

  test("an add whose answer was lost is never repeated (Toast has no idempotency key)", async () => {
    const dee = await emp("Dee New");
    let row = rowOf(await preview(), dee.id);
    mode = "lose-create";
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    mode = "ok";
    assert.match(r.body.results[0].message, /didn't answer/);
    assert.equal(staff.filter((x) => x.firstName === "Dee").length, 1, "Toast did add Dee");
    row = rowOf(await preview(), dee.id);
    if (row.kind === "local") {
      r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
      assert.equal(r.body.results[0].ok, false);
    } else {
      assert.equal(row.kind, "match", "the added person shows up to link instead");
    }
    assert.equal(staff.filter((x) => x.firstName === "Dee").length, 1, "never added twice");
  });

  test("disconnect removes the secret and the saved token", async () => {
    assert.equal((await call("DELETE", `${S()}/toast`)).status, 200);
    const { db } = await import("../server/db");
    const store = await db();
    assert.equal(await store.getSetting(`toast:${siteId}`), null);
    assert.equal(await store.getSetting(`toast_token:${siteId}`), null);
    assert.equal((await call("POST", `${S()}/employee-sync/toast/preview`)).status, 400);
  });
});
