// Employees → Sync with Square: matching, the three-way comparison, and the
// import endpoints. Square is stubbed; nothing leaves the machine.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type LocalPerson, type RemotePerson, buildPlan, compareFields, normFields, normPhone, splitName } from "../shared/employeeSync";

// ── Pure: comparison and matching ─────────────────────────────────────────────
const F = (name: string, email = "", phone = "", active = true) => normFields({ name, email, phone, active });
const local = (id: string, f: ReturnType<typeof F>, link: LocalPerson["link"] = null): LocalPerson => ({ id, fields: f, link, updatedAt: "2026-01-01T00:00:00Z" });
const remote = (id: string, f: ReturnType<typeof F>): RemotePerson => ({ externalId: id, fields: f, updatedAt: null, readOnly: null });
const linkTo = (id: string, base: Partial<ReturnType<typeof F>>) => ({ externalId: id, scope: "L1", base, syncedAt: "2026-01-01T00:00:00Z" });

describe("three-way comparison", () => {
  const base = F("Ana Ruiz", "ana@x.com", "+15550001", true);
  const state = (app: ReturnType<typeof F>, rem: ReturnType<typeof F>, b: Partial<ReturnType<typeof F>> | null = base) =>
    Object.fromEntries(compareFields(app, rem, b).map((d) => [d.field, d.state]));
  test("same on both sides is in step, even if both changed to the same value", () => {
    assert.deepEqual(state(base, base), { name: "same", email: "same", phone: "same", active: "same" });
    const both = F("Ana Ruiz", "new@x.com", "+15550001");
    assert.equal(state(both, both).email, "same");
  });
  test("a change on one side only is incoming or outgoing", () => {
    assert.equal(state(base, F("Ana Ruiz", "sq@x.com", "+15550001")).email, "incoming");
    assert.equal(state(F("Ana Ruiz", "app@x.com", "+15550001"), base).email, "outgoing");
    assert.equal(state(base, F("Ana Ruiz", "ana@x.com", "+15550001", false)).active, "incoming");
  });
  test("different changes on both sides are a conflict", () => {
    assert.equal(state(F("Ana Ruiz", "app@x.com", "+15550001"), F("Ana Ruiz", "sq@x.com", "+15550001")).email, "conflict");
  });
  test("no agreed value yet means a person decides (never assumed to be a change)", () => {
    assert.equal(state(F("Ana Ruiz", "app@x.com"), F("Ana Ruiz", "sq@x.com"), null).email, "differs");
    // Only the email has a base; the name has none.
    const s = state(F("Ana R"), F("Ana Ruiz"), { email: "" });
    assert.equal(s.name, "differs");
  });
  test("email case and phone formatting aren't differences", () => {
    assert.equal(F("A", " Ana@X.com ").email, "ana@x.com");
    assert.equal(normPhone("(555) 000-1234"), normPhone("555.000.1234"));
    assert.equal(normPhone("+1 555 000 1234"), "+15550001234");
    assert.equal(normPhone("12"), "");
  });
  test("names split at the last space", () => {
    assert.deepEqual(splitName(" Mary  Ann Smith "), { given: "Mary Ann", family: "Smith" });
    assert.deepEqual(splitName("Cher"), { given: "Cher", family: "" });
  });
});

describe("matching", () => {
  test("link first, then a unique email, then a unique name", () => {
    const plan = buildPlan(
      [local("e1", F("Ana Ruiz"), linkTo("t1", { name: "Ana Ruiz" })), local("e2", F("Benny", "ben@x.com")), local("e3", F("Cy Old"))],
      [remote("t1", F("Ana Ruiz")), remote("t2", F("Ben Ode", "BEN@x.com")), remote("t3", F("cy  old")), remote("t4", F("Dee New"))],
    );
    const by = Object.fromEntries(plan.items.map((i) => [i.key, i]));
    assert.equal(by["r:t1"].kind, "linked");
    assert.equal(by["r:t2"].kind, "match"); assert.equal(by["r:t2"].matchedBy, "email"); assert.equal(by["r:t2"].employeeId, "e2");
    assert.equal(by["r:t3"].kind, "match"); assert.equal(by["r:t3"].matchedBy, "name");
    assert.equal(by["r:t4"].kind, "new");
  });
  test("two possible matches are never guessed between", () => {
    const plan = buildPlan([local("e1", F("Sam", "a@x.com")), local("e2", F("Sam Lee", "a@x.com"))], [remote("t1", F("Sam", "a@x.com"))]);
    const r = plan.items.find((i) => i.key === "r:t1")!;
    assert.equal(r.kind, "ambiguous");
    assert.deepEqual(r.candidates.sort(), ["e1", "e2"]);
  });
  test("same name but different emails are two people", () => {
    const plan = buildPlan([local("e1", F("Jo Park", "jo1@x.com"))], [remote("t1", F("Jo Park", "jo2@x.com"))]);
    assert.equal(plan.items.find((i) => i.key === "r:t1")!.kind, "ambiguous");
  });
  test("an employee linked to someone else is never matched again", () => {
    const plan = buildPlan([local("e1", F("Jo Park"), linkTo("t9", {}))], [remote("t1", F("Jo Park"))]);
    assert.equal(plan.items.find((i) => i.key === "r:t1")!.kind, "new");
    assert.equal(plan.items.find((i) => i.key === "l:e1")!.kind, "gone");
  });
  test("inactive app employees still match (no duplicate of a past employee)", () => {
    const plan = buildPlan([local("e1", F("Old Hand", "", "", false))], [remote("t1", F("Old Hand"))]);
    assert.equal(plan.items.find((i) => i.key === "r:t1")!.kind, "match");
  });
  test("the same remote person listed twice is one row", () => {
    const plan = buildPlan([], [remote("t1", F("A B")), remote("t1", F("A B"))]);
    assert.equal(plan.items.length, 1);
  });
  test("fingerprints ignore a PIN change but notice a field change", () => {
    const a = buildPlan([local("e1", F("Ana"))], [remote("t1", F("Ana"))]).items[0].fingerprint;
    const b = buildPlan([{ ...local("e1", F("Ana")), updatedAt: "2027-01-01T00:00:00Z" }], [remote("t1", F("Ana"))]).items[0].fingerprint;
    const c = buildPlan([local("e1", F("Ana"))], [remote("t1", F("Ana", "x@y.com"))]).items[0].fingerprint;
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

// ── Server: preview / apply against a stubbed Square ──────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-employee-sync-"));
let base = "";
let server: Server;
let admin = "";
let siteId = "";

type TM = { id: string; given_name?: string; family_name?: string; email_address?: string; phone_number?: string; status?: string; is_owner?: boolean; loc?: boolean };
let team: TM[] = [];
let squareDown = false;
let searchDelayMs = 0;
let writes = 0;
const realFetch = globalThis.fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
async function stubSquare(url: string, init?: RequestInit): Promise<Response | null> {
  if (!url.startsWith("https://connect.squareup.com/")) return null;
  const p = url.replace("https://connect.squareup.com/v2", "");
  const method = init?.method ?? "GET";
  if (method !== "GET" && !p.endsWith("/search")) writes++;
  if (p === "/locations") return json({ locations: [{ id: "L1", name: "Main", timezone: "UTC", status: "ACTIVE" }] });
  if (squareDown) return new Response("<html>bad gateway</html>", { status: 200 });
  if (p === "/team-members/search") {
    if (searchDelayMs) await new Promise((r) => setTimeout(r, searchDelayMs));
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.deepEqual(body.query.filter.location_ids, ["L1"]);
    return json({ team_members: team.filter((t) => t.loc !== false).map(({ loc: _l, ...t }) => t) });
  }
  const m = p.match(/^\/team-members\/([^/]+)$/);
  if (m && method === "GET") {
    const t = team.find((x) => x.id === decodeURIComponent(m[1]));
    return t ? json({ team_member: t }) : json({ errors: [{ code: "NOT_FOUND", detail: "no" }] }, 404);
  }
  if (p === "/labor/timecards/search") {
    return json({ timecards: [{ id: "tc1", team_member_id: "tmA", start_at: "2026-11-02T09:00:00Z", end_at: "2026-11-02T17:00:00Z", breaks: [] }] });
  }
  return json({ errors: [{ code: "NOT_FOUND", detail: p }] }, 404);
}

async function call(method: string, url: string, body?: unknown, cookie = admin) {
  const hs: Record<string, string> = { Cookie: cookie, "X-Requested-With": "payroll" };
  if (body !== undefined) hs["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers: hs, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const S = () => `/api/sites/${siteId}`;
const preview = async () => { const r = await call("POST", `${S()}/employee-sync/square/preview`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const apply = (items: unknown[]) => call("POST", `${S()}/employee-sync/square/apply`, { items });
const item = (pv: any, key: string) => { const i = pv.items.find((x: any) => x.key === key); assert.ok(i, `no row ${key}`); return i; };
const employees = async () => (await call("GET", `${S()}/employees`)).body as any[];
const emp = async (name: string) => (await employees()).find((e) => e.name === name);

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
});
after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  (await import("../server/db")).closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("sync endpoints", () => {
  test("not connected: status says so and preview refuses", async () => {
    const st = await call("GET", `${S()}/employee-sync`);
    assert.equal(st.status, 200);
    assert.equal(st.body.providers[0].connected, false);
    const r = await call("POST", `${S()}/employee-sync/square/preview`);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Connect Square/);
    const t = await call("POST", `${S()}/employee-sync/toast/preview`);
    assert.equal(t.status, 400);
    assert.match(t.body.error, /Connect Toast/);
  });

  test("connect and set up: an app employee and a Square team", async () => {
    assert.equal((await call("PUT", `${S()}/square`, { token: "EAAA-test-token-123" })).status, 200);
    const st = await call("GET", `${S()}/employee-sync`);
    assert.equal(st.body.providers[0].ready, true);
    assert.equal((await call("POST", `${S()}/employees`, { name: "Ana Ruiz", role: "Cook" })).status, 200);
    assert.equal((await call("POST", `${S()}/employees`, { name: "Kiosk Only" })).status, 200);
    team = [
      { id: "tmA", given_name: "Ana", family_name: "Ruiz", email_address: "Ana@Example.com", status: "ACTIVE" },
      { id: "tmB", given_name: "Ben", family_name: "Ode", phone_number: "+1 555 000 2222", status: "ACTIVE" },
      { id: "tmC", given_name: "Cy", family_name: "Old", status: "INACTIVE" },
      { id: "tmO", given_name: "Olga", family_name: "Owner", status: "ACTIVE", is_owner: true },
      { id: "tmX", status: "ACTIVE" },
    ];
  });

  test("preview writes nothing and sorts people into rows", async () => {
    const before = await employees();
    const pv = await preview();
    assert.equal(item(pv, "r:tmA").kind, "match");
    assert.equal(item(pv, "r:tmA").matchedBy, "name");
    assert.equal(item(pv, "r:tmA").diffs.find((d: any) => d.field === "email").state, "differs");
    assert.equal(item(pv, "r:tmB").kind, "new");
    assert.equal(item(pv, "r:tmC").remote.active, false);
    assert.match(item(pv, "r:tmO").readOnly, /owner/);
    assert.ok(pv.skipped.some((s: string) => /no name/.test(s)), "nameless team member is skipped, not imported as an id");
    assert.equal(item(pv, `l:${before.find((e) => e.name === "Kiosk Only").id}`).kind, "local");
    assert.deepEqual(await employees(), before);
    assert.equal(writes, 0, "nothing is ever written to Square by an import");
  });

  test("apply: link Ana taking Square's email, add Ben", async () => {
    const pv = await preview();
    const a = item(pv, "r:tmA"), b = item(pv, "r:tmB");
    const r = await apply([
      { key: a.key, fingerprint: a.fingerprint, action: "link", fields: { email: "take" } },
      { key: b.key, fingerprint: b.fingerprint, action: "create" },
    ]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.results.every((x: any) => x.ok), JSON.stringify(r.body.results));
    const ana = await emp("Ana Ruiz");
    assert.equal(ana.email, "ana@example.com");
    assert.equal(ana.role, "Cook", "linking keeps everything else");
    assert.deepEqual(ana.linked, ["square"]);
    const ben = await emp("Ben Ode");
    assert.equal(ben.phone, "+15550002222");
    assert.equal(ben.hasPin, false);
    const again = await preview();
    assert.equal(item(again, "r:tmA").kind, "linked");
    assert.ok(item(again, "r:tmA").diffs.every((d: any) => d.state === "same"));
    const log = await call("GET", "/api/audit?limit=20");
    if (log.status === 200) assert.ok(JSON.stringify(log.body).includes("employee.sync"));
  });

  test("a row that changed since the preview is refused, nothing else is lost", async () => {
    const pv = await preview();
    const c = item(pv, "r:tmC");
    team.find((t) => t.id === "tmC")!.email_address = "cy@x.com";
    const r = await apply([{ key: c.key, fingerprint: c.fingerprint, action: "create" }]);
    assert.equal(r.status, 200);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /changed since you looked/);
    assert.equal(await emp("Cy Old"), undefined);
  });

  test("an email changed in Square comes in; a change in both places is a conflict", async () => {
    team.find((t) => t.id === "tmA")!.email_address = "ana.new@example.com";
    let pv = await preview();
    assert.equal(item(pv, "r:tmA").diffs.find((d: any) => d.field === "email").state, "incoming");
    // Now the app changes it too.
    const ana = await emp("Ana Ruiz");
    assert.equal((await call("PUT", `${S()}/employees/${ana.id}`, { email: "ana.app@example.com" })).status, 200);
    pv = await preview();
    const a = item(pv, "r:tmA");
    assert.equal(a.diffs.find((d: any) => d.field === "email").state, "conflict");
    // Keeping the app's value settles it: it becomes a change for publishing, not an incoming one.
    const r = await apply([{ key: a.key, fingerprint: a.fingerprint, action: "update", fields: { email: "keep" } }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    pv = await preview();
    assert.equal(item(pv, "r:tmA").diffs.find((d: any) => d.field === "email").state, "outgoing");
    assert.equal((await emp("Ana Ruiz")).email, "ana.app@example.com");
  });

  test("a sync never renames an app employee", async () => {
    team.find((t) => t.id === "tmA")!.given_name = "Anna";
    const pv = await preview();
    const a = item(pv, "r:tmA");
    assert.equal(a.diffs.find((d: any) => d.field === "name").state, "incoming");
    const r = await apply([{ key: a.key, fingerprint: a.fingerprint, action: "update", fields: { name: "take" } }]);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /pay history follows the name/);
    assert.ok(await emp("Ana Ruiz"));
  });

  test("Square timecards for a linked person use the app's name", async () => {
    const r = await call("GET", `${S()}/square/pull?start=2026-11-02&end=2026-11-02`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shifts[0].employee, "Ana Ruiz", "not Square's new 'Anna Ruiz'");
  });

  test("marked inactive in Square: refused while clocked in, applied after", async () => {
    const ben = await emp("Ben Ode");
    const at = new Date(Date.now() - 3600_000).toISOString();
    assert.equal((await call("POST", `${S()}/punches`, { employeeId: ben.id, type: "in", at, note: "test" })).status, 200);
    team.find((t) => t.id === "tmB")!.status = "INACTIVE";
    let pv = await preview();
    let b = item(pv, "r:tmB");
    assert.equal(b.diffs.find((d: any) => d.field === "active").state, "incoming");
    let r = await apply([{ key: b.key, fingerprint: b.fingerprint, action: "update", fields: { active: "take" } }]);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /clocked in/);
    assert.equal((await emp("Ben Ode")).active, true);
    assert.equal((await call("POST", `${S()}/punches`, { employeeId: ben.id, type: "out", at: new Date().toISOString(), note: "test" })).status, 200);
    pv = await preview(); b = item(pv, "r:tmB");
    r = await apply([{ key: b.key, fingerprint: b.fingerprint, action: "update", fields: { active: "take" } }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal((await emp("Ben Ode")).active, false);
  });

  test("someone removed from the Square location shows as no longer there, and can be unlinked", async () => {
    team.find((t) => t.id === "tmB")!.loc = false;
    const pv = await preview();
    const b = item(pv, "r:tmB");
    assert.equal(b.elsewhere, true);
    assert.equal(b.kind, "linked");
    const r = await apply([{ key: b.key, fingerprint: b.fingerprint, action: "unlink" }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.deepEqual((await emp("Ben Ode")).linked, []);
    // Gone entirely from Square and unlinked: Ben isn't offered as new (he's not at the location).
    const after = await preview();
    assert.equal(after.items.find((x: any) => x.key === "r:tmB"), undefined);
    team.find((t) => t.id === "tmB")!.loc = true;
  });

  test("a garbled Square reply changes nothing", async () => {
    const before = await employees();
    squareDown = true;
    const r = await call("POST", `${S()}/employee-sync/square/preview`);
    squareDown = false;
    assert.notEqual(r.status, 200);
    assert.deepEqual(await employees(), before);
  });

  test("two syncs at once never add the same person twice", async () => {
    team.push({ id: "tmD", given_name: "Dee", family_name: "New", status: "ACTIVE" });
    const pv = await preview();
    const d = item(pv, "r:tmD");
    searchDelayMs = 50;
    const [r1, r2] = await Promise.all([apply([{ key: d.key, fingerprint: d.fingerprint, action: "create" }]), apply([{ key: d.key, fingerprint: d.fingerprint, action: "create" }])]);
    searchDelayMs = 0;
    const statuses = [r1.status, r2.status].sort();
    assert.ok(statuses[0] === 200, JSON.stringify([r1.body, r2.body]));
    assert.equal((await employees()).filter((e) => e.name === "Dee New").length, 1);
  });

  test("a name with earlier pay history needs a 'same person' confirmation", async () => {
    await call("PUT", `${S()}/wages`, [{ name: "Eve Past", payBasis: "hourly", hourlyRate: 20 }]);
    team.push({ id: "tmE", given_name: "Eve", family_name: "Past", status: "ACTIVE" });
    let pv = await preview();
    let e = item(pv, "r:tmE");
    assert.match(e.history, /pay history/);
    let r = await apply([{ key: e.key, fingerprint: e.fingerprint, action: "create" }]);
    assert.equal(r.body.results[0].ok, false);
    pv = await preview(); e = item(pv, "r:tmE");
    r = await apply([{ key: e.key, fingerprint: e.fingerprint, action: "create", sameAsHistory: true }]);
    assert.ok(r.body.results[0].ok);
  });

  test("a former name of someone on the list isn't added as a new person, even with a yes", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Ivy Then" })).status, 200);
    const shifts = [{ id: "s1", employee: "Ivy Then", date: "2026-01-05", start: 600, end: 1260, breakMinutes: 0, role: "", source: "csv", note: "" }];
    const doc = { siteId, label: "Ivy", filename: "ivy.csv", source: "csv", status: "final", notes: "", periodStart: "2026-01-05", periodEnd: "2026-01-05", shifts, employees: [], manualEmployees: [], rules: {} };
    assert.equal((await call("POST", "/api/timesheets", { doc })).status, 200);
    assert.equal((await call("PUT", `${S()}/employees/${(await emp("Ivy Then")).id}`, { name: "Ivy Now" })).status, 200);
    team.push({ id: "tmI", given_name: "Ivy", family_name: "Then", status: "ACTIVE" });
    const i = item(await preview(), "r:tmI");
    assert.equal(i.blocked, "Ivy Now is already on the list and used to be called Ivy Then. Same person? Give both the same email. Someone else? Change the name slightly in Square first.");
    const r = await apply([{ key: i.key, fingerprint: i.fingerprint, action: "create", sameAsHistory: true }]);
    assert.equal(r.body.results[0].ok, false);
    assert.equal((await employees()).filter((e) => /^Ivy/.test(e.name)).length, 1);
  });

  test("bad input is refused", async () => {
    assert.equal((await apply([])).status, 400);
    assert.equal((await call("POST", `${S()}/employees`, { name: "Bad Mail", email: "nope" })).status, 400);
    assert.equal((await call("POST", `/api/sites/nope/employee-sync/square/preview`)).status, 404);
  });

  test("signed out: no access", async () => {
    assert.equal((await call("POST", `${S()}/employee-sync/square/preview`, undefined, "")).status, 401);
  });
});

describe("review fixes", () => {
  test("an odd old entry elsewhere in the list doesn't block a sync", async () => {
    const { db } = await import("../server/db");
    const { invalidateEmployeeCache } = await import("../server/employees");
    const store = await db();
    const key = `employees:${siteId}`;
    const dirNow = JSON.parse((await store.getSetting(key))!);
    const t = "2026-01-01T00:00:00Z";
    dirNow.employees.push({ id: "emp_legacy1", name: "Old Dup", role: "", active: false, pinHash: null, createdAt: t, updatedAt: t });
    dirNow.employees.push({ id: "emp_legacy2", name: "old dup", role: "", active: false, pinHash: null, createdAt: t, updatedAt: t });
    await store.setSetting(key, JSON.stringify(dirNow));
    invalidateEmployeeCache();
    team.push({ id: "tmF", given_name: "Fay", family_name: "Fresh", status: "ACTIVE" });
    const pv = await preview();
    const f = item(pv, "r:tmF");
    const r = await apply([{ key: f.key, fingerprint: f.fingerprint, action: "create" }]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.results[0].ok);
  });

  test("two rows can't both link to the same employee", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Gil Twin", email: "gil@x.com" })).status, 200);
    assert.equal((await call("POST", `${S()}/employees`, { name: "Gil T", email: "gil@x.com" })).status, 200);
    team.push({ id: "tmG1", given_name: "Gil", family_name: "Twin", email_address: "gil@x.com", status: "ACTIVE" });
    team.push({ id: "tmG2", given_name: "Gilbert", family_name: "Twin", email_address: "gil@x.com", status: "ACTIVE" });
    const pv = await preview();
    const g1 = item(pv, "r:tmG1"), g2 = item(pv, "r:tmG2");
    assert.equal(g1.kind, "ambiguous"); assert.equal(g2.kind, "ambiguous");
    const target = (await emp("Gil Twin")).id;
    const r = await apply([
      { key: g1.key, fingerprint: g1.fingerprint, action: "link", employeeId: target },
      { key: g2.key, fingerprint: g2.fingerprint, action: "link", employeeId: target },
    ]);
    assert.deepEqual(r.body.results.map((x: any) => x.ok), [true, false]);
    assert.match(r.body.results[1].message, /already linked/);
    const again = await preview();
    assert.equal(item(again, "r:tmG1").kind, "linked");
  });

  test("an employee edited after the preview isn't overwritten", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Hal Edit" })).status, 200);
    team.push({ id: "tmH", given_name: "Hal", family_name: "Edit", email_address: "hal@sq.com", status: "ACTIVE" });
    const pv = await preview();
    const hRow = item(pv, "r:tmH");
    const hal = await emp("Hal Edit");
    assert.equal((await call("PUT", `${S()}/employees/${hal.id}`, { email: "hal@app.com" })).status, 200);
    const r = await apply([{ key: hRow.key, fingerprint: hRow.fingerprint, action: "link", fields: { email: "take" } }]);
    assert.equal(r.body.results[0].ok, false);
    assert.match(r.body.results[0].message, /changed since you looked/);
    assert.equal((await emp("Hal Edit")).email, "hal@app.com");
  });

  test("after the Square location changes, an earlier link is matched again, not added twice", async () => {
    const { db } = await import("../server/db");
    const { invalidateEmployeeCache } = await import("../server/employees");
    const store = await db();
    const key = `employees:${siteId}`;
    const d = JSON.parse((await store.getSetting(key))!);
    const t = "2026-01-01T00:00:00Z";
    d.employees.push({ id: "emp_jonathan", name: "Jonathan Smith", role: "", active: true, pinHash: null, createdAt: t, updatedAt: t, links: { square: { externalId: "tmJ", scope: "OLD_LOC", base: {}, syncedAt: t } } });
    await store.setSetting(key, JSON.stringify(d));
    invalidateEmployeeCache();
    team.push({ id: "tmJ", given_name: "Jon", family_name: "Smith", status: "ACTIVE" });
    const pv = await preview();
    const j = item(pv, "r:tmJ");
    assert.equal(j.kind, "match");
    assert.equal(j.matchedBy, "previous");
    assert.equal(j.employeeId, "emp_jonathan");
    const r = await apply([{ key: j.key, fingerprint: j.fingerprint, action: "link" }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.equal((await employees()).filter((e) => /Smith/.test(e.name)).length, 1);
  });

  test("linking someone whose pay history is under Square's name warns first", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Kat Lee" })).status, 200);
    await call("PUT", `${S()}/wages`, [{ name: "Kathy Lee", payBasis: "hourly", hourlyRate: 18 }]);
    team.push({ id: "tmK", given_name: "Kathy", family_name: "Lee", email_address: "kat@x.com", status: "ACTIVE" });
    const kat = await emp("Kat Lee");
    assert.equal((await call("PUT", `${S()}/employees/${kat.id}`, { email: "kat@x.com" })).status, 200);
    const pv = await preview();
    const k = item(pv, "r:tmK");
    assert.equal(k.kind, "match");
    assert.match(k.nameWarning, /Pay history here is under "Kathy Lee"/);
  });

  test("an unknown service name is a clean 404", async () => {
    assert.equal((await call("POST", `${S()}/employee-sync/constructor/preview`)).status, 404);
    assert.equal((await call("POST", `${S()}/employee-sync/__proto__/preview`)).status, 404);
  });
});

describe("restore safety", () => {
  test("a sync change isn't saved over a restore that started meanwhile", async () => {
    const { mutateDirectory } = await import("../server/employees");
    const { withMaintenance } = await import("../server/maintenance");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const restore = withMaintenance("restore", async () => { started(); await held; });
    await running;
    await assert.rejects(
      mutateDirectory(siteId, (list) => ({ employees: [...list.map((e) => ({ ...e })), { id: "emp_x", name: "During Restore", role: "", active: true, pinHash: null, createdAt: "", updatedAt: "" }], result: null })),
      /restore or database change/,
    );
    release();
    await restore;
    assert.equal(await emp("During Restore"), undefined);
  });

  test("nor over a restore that started and finished while it was being prepared", async () => {
    const { mutateDirectory } = await import("../server/employees");
    const { withMaintenance, maintenanceEpoch } = await import("../server/maintenance");
    const epoch = maintenanceEpoch();
    await withMaintenance("restore", async () => undefined);
    await assert.rejects(
      mutateDirectory(siteId, (list) => ({ employees: [...list.map((e) => ({ ...e })), { id: "emp_y", name: "After Restore", role: "", active: true, pinHash: null, createdAt: "", updatedAt: "" }], result: null }), { epoch }),
      /restore or database change/,
    );
    assert.equal(await emp("After Restore"), undefined);
  });

  test("marking inactive warns about a clock-in left open long ago", async () => {
    assert.equal((await call("POST", `${S()}/employees`, { name: "Old Open" })).status, 200);
    const oo = await emp("Old Open");
    const at = new Date(Date.now() - 20 * 3600_000).toISOString();
    assert.equal((await call("POST", `${S()}/punches`, { employeeId: oo.id, type: "in", at, note: "test" })).status, 200);
    team.push({ id: "tmOO", given_name: "Old", family_name: "Open", status: "ACTIVE" });
    let pv = await preview();
    let r0 = item(pv, "r:tmOO");
    assert.ok((await apply([{ key: r0.key, fingerprint: r0.fingerprint, action: "link" }])).body.results[0].ok);
    team.find((t) => t.id === "tmOO")!.status = "INACTIVE";
    pv = await preview(); r0 = item(pv, "r:tmOO");
    const r = await apply([{ key: r0.key, fingerprint: r0.fingerprint, action: "update", fields: { active: "take" } }]);
    assert.ok(r.body.results[0].ok, JSON.stringify(r.body));
    assert.match(r.body.results[0].message, /never closed/);
  });
});
