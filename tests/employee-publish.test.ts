// Employees → Sync, sending app changes to Square (publish). Square is stubbed:
// every write it receives is recorded so the tests can check exactly what was sent.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-employee-publish-"));
let base = "";
let server: Server;
let admin = "";
let siteId = "";

type TM = { id: string; given_name?: string; family_name?: string; email_address?: string | null; phone_number?: string | null; status?: string; is_owner?: boolean; assigned_locations?: any };
const at = (...ids: string[]) => ({ assignment_type: "EXPLICIT_LOCATIONS", location_ids: ids });
let team: TM[] = [];
const sent: { method: string; path: string; body: any }[] = [];
const keys = new Map<string, string>(); // idempotency key → team member id
let mode: "ok" | "no-write" | "lose-create-answer" | "down" | "ignore-email" = "ok";
let n = 0;
const realFetch = globalThis.fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
async function stubSquare(url: string, init?: RequestInit): Promise<Response | null> {
  if (!url.startsWith("https://connect.squareup.com/")) return null;
  const p = url.replace("https://connect.squareup.com/v2", "");
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (p === "/locations") return json({ locations: [{ id: "L1", name: "Main", timezone: "UTC", status: "ACTIVE" }] });
  if (p === "/team-members/search") {
    const loc = body?.query?.filter?.location_ids?.[0];
    const inLoc = (t: TM) => !loc || t.assigned_locations?.assignment_type === "ALL_CURRENT_AND_FUTURE_LOCATIONS" || (t.assigned_locations?.location_ids ?? ["L1"]).includes(loc);
    return json({ team_members: team.filter(inLoc) });
  }
  if (method !== "GET") sent.push({ method, path: p, body });
  if (mode === "no-write" && method !== "GET") return json({ errors: [{ code: "INSUFFICIENT_SCOPES", detail: "needs EMPLOYEES_WRITE" }] }, 403);
  if (mode === "down" && method !== "GET") return new Response("bad gateway", { status: 502 });
  if (p === "/team-members" && method === "POST") {
    const existing = keys.get(body.idempotency_key);
    // Square added them, but every answer is lost on the way back (retries included).
    if (existing && mode === "lose-create-answer") return new Response("upstream reset", { status: 502 });
    if (existing) return json({ team_member: team.find((t) => t.id === existing) });
    const t: TM = { id: `tm_new${++n}`, given_name: body.team_member.given_name, family_name: body.team_member.family_name, email_address: body.team_member.email_address ?? null, phone_number: body.team_member.phone_number ?? null, status: "ACTIVE", assigned_locations: body.team_member.assigned_locations };
    team.push(t);
    keys.set(body.idempotency_key, t.id);
    if (mode === "lose-create-answer") return new Response("upstream reset", { status: 502 });
    return json({ team_member: t });
  }
  const m = p.match(/^\/team-members\/([^/]+)$/);
  if (m) {
    const t = team.find((x) => x.id === decodeURIComponent(m[1]));
    if (!t) return json({ errors: [{ code: "NOT_FOUND", detail: "no" }] }, 404);
    if (method === "PUT") {
      if (t.is_owner) return json({ errors: [{ code: "BAD_REQUEST", detail: "The account owner can't be updated." }] }, 400);
      const { email_address, ...rest } = body.team_member;
      Object.assign(t, mode === "ignore-email" ? rest : body.team_member);
      void email_address;
    }
    return json({ team_member: t });
  }
  return json({ errors: [{ code: "NOT_FOUND", detail: p }] }, 404);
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
const preview = async () => { const r = await call("POST", `${S()}/employee-sync/square/preview`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const publish = (items: unknown[]) => call("POST", `${S()}/employee-sync/square/publish`, { items });
const employees = async () => (await call("GET", `${S()}/employees`)).body as any[];
const emp = async (name: string) => (await employees()).find((e) => e.name === name);
const rowOf = (pv: any, employeeId: string) => pv.items.find((i: any) => i.employeeId === employeeId);
const tm = (id: string) => team.find((t) => t.id === id)!;

before(async () => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => (await stubSquare(String(input?.url ?? input), init)) ?? realFetch(input, init)) as typeof fetch;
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
  assert.equal((await call("PUT", `${S()}/square`, { token: "EAAA-test-token-123" })).status, 200);
  team = [
    { id: "tmA", given_name: "Ana", family_name: "Ruiz", email_address: "ana@x.com", status: "ACTIVE", assigned_locations: at("L1") },
    { id: "tmO", given_name: "Olga", family_name: "Owner", status: "ACTIVE", is_owner: true, assigned_locations: at("L1") },
    { id: "tmOther", given_name: "Pat", family_name: "Away", email_address: "pat@x.com", status: "ACTIVE", assigned_locations: at("L2") },
  ];
  for (const e of [{ name: "Ana Ruiz" }, { name: "Olga Owner" }, { name: "Zed New", email: "zed@x.com", phone: "+1 555 010 2000" }, { name: "Solo" }, { name: "Ian Idle", active: false }, { name: "Pat Away", email: "pat@x.com" }]) {
    assert.equal((await call("POST", `${S()}/employees`, e)).status, 200);
  }
  // Link Ana and Olga the way a person would on the Sync screen.
  const pv = await preview();
  const items = pv.items.filter((i: any) => i.kind === "match").map((i: any) => ({ key: i.key, fingerprint: i.fingerprint, action: "link", fields: { email: "take" } }));
  const r = await call("POST", `${S()}/employee-sync/square/apply`, { items });
  assert.ok(r.body.results.every((x: any) => x.ok), JSON.stringify(r.body));
});
after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  (await import("../server/db")).closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("publish to Square", () => {
  test("adds an app-only person at this location, once, with an idempotency key", async () => {
    const zed = await emp("Zed New");
    const row = rowOf(await preview(), zed.id);
    assert.equal(row.kind, "local");
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.team_member.given_name, "Zed");
    assert.equal(sent[0].body.team_member.family_name, "New");
    assert.deepEqual(sent[0].body.team_member.assigned_locations, at("L1"));
    assert.ok(sent[0].body.idempotency_key);
    const after = rowOf(await preview(), zed.id);
    assert.equal(after.kind, "linked");
    assert.ok(after.diffs.every((d: any) => d.state === "same"), JSON.stringify(after.diffs));
  });

  test("refuses people Square can't take, without sending anything", async () => {
    const pv = await preview();
    sent.length = 0;
    const solo = rowOf(pv, (await emp("Solo")).id), ian = rowOf(pv, (await emp("Ian Idle")).id);
    const r = await publish([
      { key: solo.key, fingerprint: solo.fingerprint, action: "create" },
      { key: ian.key, fingerprint: ian.fingerprint, action: "create" },
    ]);
    assert.match(r.body.results[0].message, /first and last name/);
    assert.match(r.body.results[1].message, /inactive/);
    assert.equal(sent.length, 0);
  });

  test("someone already in Square at another location is never added twice", async () => {
    const row = rowOf(await preview(), (await emp("Pat Away")).id);
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /already has Pat Away/);
    assert.equal(sent.length, 0);
  });

  test("a lost answer to an add is finished by sending again, without a second person", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Lou Lost" })).status, 200);
    const lou = await emp("Lou Lost");
    let row = rowOf(await preview(), lou.id);
    mode = "lose-create-answer";
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    mode = "ok";
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /won't be added twice/);
    // Square did add them. The preview now shows the matching person; sending again reuses the key.
    row = rowOf(await preview(), lou.id);
    assert.equal(row.kind, "match", "the person Square added shows up as a match, not as a second new person");
    assert.equal(team.filter((t) => t.given_name === "Lou").length, 1);
  });

  test("sends only the changed field, and only when Square still has what was on screen", async () => {
    const ana = await emp("Ana Ruiz");
    assert.equal((await call("PUT", `${S()}/employees/${ana.id}`, { email: "ana.app@x.com", phone: "555 222 3333" })).status, 200);
    let row = rowOf(await preview(), ana.id);
    assert.equal(row.diffs.find((d: any) => d.field === "email").state, "outgoing");
    // Someone edits Ana's email in Square after the preview.
    tm("tmA").email_address = "ana.square@x.com";
    sent.length = 0;
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    assert.equal(r.body.results[0].ok, false);
    assert.equal(sent.length, 0, "nothing overwritten");
    // Now a conflict: both changed. The person explicitly sends the app's value.
    row = rowOf(await preview(), ana.id);
    assert.equal(row.diffs.find((d: any) => d.field === "email").state, "conflict");
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(sent[0].body.team_member), ["email_address"]);
    assert.equal(tm("tmA").email_address, "ana.app@x.com");
    row = rowOf(await preview(), ana.id);
    assert.equal(row.diffs.find((d: any) => d.field === "email").state, "same");
    assert.equal(row.diffs.find((d: any) => d.field === "phone").state, "outgoing", "the phone change wasn't sent, so it's still waiting");
  });

  test("a field with nothing to send is refused", async () => {
    const ana = await emp("Ana Ruiz");
    const row = rowOf(await preview(), ana.id);
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["name"] }]);
    assert.match(r.body.results[0].message, /nothing to send/);
  });

  test("status is only sent for someone who works at this Square location alone", async () => {
    const ana = await emp("Ana Ruiz");
    assert.equal((await call("PUT", `${S()}/employees/${ana.id}`, { active: false })).status, 200);
    tm("tmA").assigned_locations = at("L1", "L2");
    let row = rowOf(await preview(), ana.id);
    assert.equal(row.diffs.find((d: any) => d.field === "active").state, "outgoing");
    sent.length = 0;
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["active"] }]);
    assert.match(r.body.results[0].message, /other Square locations/);
    assert.equal(sent.length, 0);
    tm("tmA").assigned_locations = at("L1");
    row = rowOf(await preview(), ana.id);
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["active"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal(tm("tmA").status, "INACTIVE");
  });

  test("the Square account owner is never changed", async () => {
    const olga = await emp("Olga Owner");
    assert.equal((await call("PUT", `${S()}/employees/${olga.id}`, { email: "olga@x.com" })).status, 200);
    const row = rowOf(await preview(), olga.id);
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    assert.match(r.body.results[0].message, /account owner/);
    assert.equal(sent.length, 0);
  });

  test("a token that can't write stops the run with one clear message", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Wes One" })).status, 200);
    assert.equal((await call("POST", `${S()}/employees`, { name: "Wes Two" })).status, 200);
    const pv = await preview();
    const a = rowOf(pv, (await emp("Wes One")).id), b = rowOf(pv, (await emp("Wes Two")).id);
    mode = "no-write";
    sent.length = 0;
    const r = await publish([{ key: a.key, fingerprint: a.fingerprint, action: "create" }, { key: b.key, fingerprint: b.fingerprint, action: "create" }]);
    mode = "ok";
    assert.match(r.body.stopped, /Employees \(write\)/);
    assert.equal(sent.length, 1, "stopped after the first refusal");
    assert.match(r.body.results[1].message, /Not sent/);
    // Refused for sure, so the next try starts fresh (no stale pending key).
    const again = rowOf(await preview(), (await emp("Wes One")).id);
    const r2 = await publish([{ key: again.key, fingerprint: again.fingerprint, action: "create" }]);
    assert.ok(r2.body.results[0].ok, JSON.stringify(r2.body));
  });

  test("an employee edited after the preview isn't sent", async () => {
    const zed = await emp("Zed New");
    assert.equal((await call("PUT", `${S()}/employees/${zed.id}`, { email: "zed2@x.com" })).status, 200);
    const row = rowOf(await preview(), zed.id);
    assert.equal((await call("PUT", `${S()}/employees/${zed.id}`, { email: "zed3@x.com" })).status, 200);
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    assert.match(r.body.results[0].message, /changed since you looked/);
    assert.equal(sent.length, 0);
  });
});

describe("publish: review fixes", () => {
  test("a send that never reached Square, then the person added by hand: not added twice", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Max Hand" })).status, 200);
    const max = await emp("Max Hand");
    let row = rowOf(await preview(), max.id);
    mode = "down";
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    mode = "ok";
    assert.match(r.body.results[0].message, /didn't answer/);
    team.push({ id: "tm_hand", given_name: "Max", family_name: "Hand", status: "ACTIVE", assigned_locations: at("L2") });
    row = rowOf(await preview(), max.id);
    sent.length = 0;
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /was added to Square earlier/);
    assert.equal(sent.length, 0);
    assert.equal(team.filter((t) => t.given_name === "Max").length, 1);
  });

  test("someone linked under an earlier Square location isn't added again", async () => {
    const { db } = await import("../server/db");
    const { invalidateEmployeeCache } = await import("../server/employees");
    const store = await db();
    const key = `employees:${siteId}`;
    const d = JSON.parse((await store.getSetting(key))!);
    d.employees.push({ id: "emp_jon", name: "Jonathan Smith", role: "", active: true, pinHash: null, createdAt: "", updatedAt: "", links: { square: { externalId: "tmJ", scope: "L0", base: {}, syncedAt: "" } } });
    await store.setSetting(key, JSON.stringify(d));
    invalidateEmployeeCache();
    team.push({ id: "tmJ", given_name: "Jon", family_name: "Smith", status: "ACTIVE", assigned_locations: at("L2") });
    const row = rowOf(await preview(), "emp_jon");
    assert.equal(row.kind, "local");
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    assert.match(r.body.results[0].message, /already in Square as Jon Smith/);
    assert.equal(sent.length, 0);
  });

  test("an empty value is only sent over Square's when the person asked to clear it", async () => {
    team.push({ id: "tmSol", given_name: "Sol", family_name: "Oh", email_address: "sol@x.com", phone_number: "+15550109999", status: "ACTIVE", assigned_locations: at("L1") });
    assert.equal((await call("POST", `${S()}/employees`, { name: "Sol Oh" })).status, 200);
    let pv = await preview();
    const m = pv.items.find((i: any) => i.key === "r:tmSol");
    assert.ok((await call("POST", `${S()}/employee-sync/square/apply`, { items: [{ key: m.key, fingerprint: m.fingerprint, action: "link" }] })).body.results[0].ok);
    const sol = await emp("Sol Oh");
    let row = rowOf(await preview(), sol.id);
    sent.length = 0;
    let r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email", "phone"] }]);
    assert.match(r.body.results[0].message, /Clear in Square/);
    assert.equal(sent.length, 0);
    assert.equal(tm("tmSol").email_address, "sol@x.com");
    row = rowOf(await preview(), sol.id);
    r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["phone"], clear: ["phone"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal(tm("tmSol").phone_number, null);
    assert.equal(tm("tmSol").email_address, "sol@x.com");
  });

  test("Square keeping its own value is reported, not called sent", async () => {
    const zed = await emp("Zed New");
    let row = rowOf(await preview(), zed.id);
    // Zed's email was changed in the app in an earlier test; make sure it's outgoing.
    if (row.diffs.find((d: any) => d.field === "email").state !== "outgoing") {
      assert.equal((await call("PUT", `${S()}/employees/${zed.id}`, { email: "zed9@x.com" })).status, 200);
      row = rowOf(await preview(), zed.id);
    }
    mode = "ignore-email";
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["email"] }]);
    mode = "ok";
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /kept its own email/);
    assert.equal(rowOf(await preview(), zed.id).diffs.find((d: any) => d.field === "email").state, "outgoing", "still waiting to be sent");
  });

  test("a renamed person keeps Square's first/last split when the first name is the same", async () => {
    team.push({ id: "tmMary", given_name: "Mary", family_name: "Ann Smith", status: "ACTIVE", assigned_locations: at("L1") });
    assert.equal((await call("POST", `${S()}/employees`, { name: "Mary Ann Smith" })).status, 200);
    const pv = await preview();
    const m = pv.items.find((i: any) => i.key === "r:tmMary");
    assert.ok((await call("POST", `${S()}/employee-sync/square/apply`, { items: [{ key: m.key, fingerprint: m.fingerprint, action: "link" }] })).body.results[0].ok);
    const mary = await emp("Mary Ann Smith");
    assert.equal((await call("PUT", `${S()}/employees/${mary.id}`, { name: "Mary Ann Smyth" })).status, 200);
    const row = rowOf(await preview(), mary.id);
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "update", fields: ["name"] }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.deepEqual(sent[0].body.team_member, { given_name: "Mary", family_name: "Ann Smyth" });
  });

  test("a phone without a country code isn't sent", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Pho Ne", phone: "555 010 3000" })).status, 200);
    const row = rowOf(await preview(), (await emp("Pho Ne")).id);
    sent.length = 0;
    const r = await publish([{ key: row.key, fingerprint: row.fingerprint, action: "create" }]);
    assert.match(r.body.results[0].message, /country code/);
    assert.equal(sent.length, 0);
  });
});
