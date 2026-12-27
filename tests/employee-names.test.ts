// A name that already has pay history at a location: adding or renaming someone to
// it asks "is this the same person?" first, so a new hire can't open a former
// employee's pay statements in the staff portal. Covers adding one person, importing
// names and renaming (the Square sync is in employee-sync.test.ts).
// Runs a real server on a temporary SQLite database. Everyone here is invented.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ownerOf } from "../shared/portal";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-names-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.KIOSK_HOST;

let base = "";
let server: Server;
let admin = "";
let siteId = "";
let pinNo = 3100;

async function call(method: string, url: string, body?: unknown, cookie = admin) {
  const headers: Record<string, string> = { "X-Requested-With": "payroll" };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const S = () => `/api/sites/${siteId}`;
const cookieOf = (r: { headers: Headers }) => (r.headers.get("set-cookie") ?? "").split(";")[0];
const rate = (name: string, fullDayRate = 100) => ({
  name, categoryId: "custom", payBasis: "day_rate", fullDayRate, halfDayRate: fullDayRate / 2, hourlyRate: 0, isNetPay: true, excluded: false, adjustments: {}, bonuses: [], deductions: [],
});
async function sheet(label: string, names: string[], dates: string[], final = true): Promise<string> {
  const doc = {
    siteId, label, filename: `${label}.csv`, source: "csv", status: "draft", notes: "", periodStart: dates[0], periodEnd: dates.at(-1),
    shifts: names.flatMap((n, i) => dates.map((d, j) => ({ id: `s${i}-${j}`, employee: n, date: d, start: 600, end: 1260, breakMinutes: 0, role: "", source: "csv", note: "" }))),
    employees: names.map((n) => rate(n)), manualEmployees: [], rules: {},
  };
  const r = await call("POST", "/api/timesheets", { doc });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  if (final) assert.equal((await call("PATCH", `/api/timesheets/${r.body.id}`, { status: "final" })).status, 200);
  return r.body.id;
}
const staff = async () => (await call("GET", `${S()}/employees`)).body as any[];
const idOf = async (name: string) => (await staff()).find((e) => e.name === name)?.id as string;
const add = (name: string, more: Record<string, unknown> = {}) => call("POST", `${S()}/employees`, { name, pin: String(++pinNo), ...more });
const rename = (id: string, name: string, more: Record<string, unknown> = {}) => call("PUT", `${S()}/employees/${id}`, { name, ...more });
/** Labels of the pay statements this person sees in the staff portal. */
async function statements(name: string): Promise<string[]> {
  const pin = String(++pinNo);
  assert.equal((await call("PUT", `${S()}/employees/${await idOf(name)}`, { pin })).status, 200);
  const r = await call("POST", "/api/portal/login", { siteId, name, pin }, "");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (await call("GET", "/api/portal/statements", undefined, cookieOf(r))).body.map((s: any) => s.label);
}

before(async () => {
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  const { initDatabase } = await import("../server/db");
  await initDatabase();
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  routes.registerRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const code = (await import("../server/auth")).getSetupCode();
  admin = cookieOf(await call("POST", "/api/auth/setup", { username: "owner", password: "correct horse", setupCode: code }, ""));
  siteId = (await call("GET", "/api/bootstrap")).body.sites[0].id;
  assert.equal((await call("PUT", S(), { timeSource: "kiosk" })).status, 200);
  assert.equal((await call("PUT", `${S()}/portal`, { enabled: true })).status, 200);
  // Lena worked here and left. Milo and Nils are only in timesheets so far.
  assert.equal((await add("Lena Frost")).status, 200);
  await sheet("January", ["Lena Frost", "Milo Hart", "Nils Berg"], ["2026-01-05"]);
  assert.equal((await call("DELETE", `${S()}/employees/${await idOf("Lena Frost")}`)).status, 200);
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a new hire with a former employee's name isn't added until someone says who it is", async () => {
  const r = await add("lena  FROST");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, "pay_history");
  assert.match(r.body.error, /already has pay history here \(finalized timesheets\)/);
  assert.match(r.body.error, /slightly different name/);
  assert.equal((await staff()).length, 0, "nobody was added");

  // Someone new: a slightly different name, and none of Lena's statements.
  assert.equal((await add("Lena B Frost")).status, 200);
  assert.deepEqual(await statements("Lena B Frost"), []);

  // Lena herself, back again: confirmed, and her earlier statements are there.
  const back = await add("Lena Frost", { samePerson: true });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual(await statements("Lena Frost"), ["January"]);
});

test("renaming someone to a name with pay history asks the same question", async () => {
  assert.equal((await add("Mila Hart")).status, 200);
  const id = await idOf("Mila Hart");
  const r = await rename(id, "Milo Hart");
  assert.deepEqual([r.status, r.body.code], [409, "pay_history"]);
  assert.equal((await rename(id, "Milo Hart", { samePerson: "yes" })).status, 409, "only a plain true counts as a yes");
  assert.deepEqual(await statements("Mila Hart"), []);
  assert.equal((await rename(id, "Milo Hart", { samePerson: true })).status, 200);
  assert.deepEqual(await statements("Milo Hart"), ["January"]);
});

test("records under both names: the same person's are joined only when nothing has to be guessed", async () => {
  const id = await idOf("Milo Hart");
  const save = (name: string, n: number) => call("PUT", `${S()}/pay/rates`, { effectiveFrom: "", entries: [rate(name, n)] });
  await save("Milo Hart", 100);
  await save("Milo Harte", 130);
  const advance = async (employee: string) => assert.equal((await call("POST", `${S()}/pay/advances`, { employee, amount: 60, date: "2026-02-01", mode: "periods", periods: 2 })).status, 200);
  await advance("Milo Hart");
  await advance("Milo Harte");
  const no = await rename(id, "Milo Harte", { samePerson: true });
  assert.deepEqual([no.status, no.body.code], [409, "rename_conflict"]);
  assert.equal(no.body.error, "Milo Hart and Milo Harte each have a saved rate and an advance still owed. Make them match or remove one first, so nobody is paid the wrong amount.");
  assert.ok(await idOf("Milo Hart"), "nothing was changed");

  await save("Milo Harte", 100);
  const list = (await call("GET", `${S()}/pay/advances`)).body;
  assert.equal((await call("DELETE", `${S()}/pay/advances/${list.find((a: any) => a.employee === "Milo Harte").id}`)).status, 200);
  const yes = await rename(id, "Milo Harte", { samePerson: true });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.deepEqual((await call("GET", `${S()}/wages`)).body.map((w: any) => w.name), ["Milo Harte"], "one saved rate, not two");
  assert.deepEqual((await call("GET", `${S()}/pay/advances`)).body.map((a: any) => a.employee), ["Milo Harte"]);

  // A draft that pays both names: still a person's decision, when it is finalized.
  const both = await sheet("Both", ["Milo Harte", "Milo Hartley"], ["2026-03-02"], false);
  assert.equal((await rename(id, "Milo Hartley", { samePerson: true })).status, 200);
  const d = await call("PATCH", `/api/timesheets/${both}`, { status: "final" });
  assert.equal(d.status, 409);
  assert.match(d.body.error, /Milo Harte was renamed to Milo Hartley\./);
  assert.equal((await rename(id, "Milo Harte")).status, 200);
  await call("DELETE", `/api/timesheets/${both}`);
});

test("a former name of someone still on the list can't be taken, even with a yes", async () => {
  // Milo Harte was paid as "Milo Hart" in January.
  for (const more of [{}, { samePerson: true }]) {
    const r = await add("Milo Hart", more);
    assert.deepEqual([r.status, r.body.code], [409, "former_name"], JSON.stringify(r.body));
    assert.equal(r.body.error, "Milo Harte is already on the list and used to be called Milo Hart. If this is someone else, use a slightly different name.");
  }
  const lena = await idOf("Lena B Frost");
  assert.equal((await rename(lena, "Milo Hart", { samePerson: true })).body.code, "former_name");
  assert.deepEqual(await statements("Milo Harte"), ["January"], "he still sees his own");
  assert.ok(!(await call("GET", `${S()}/employee-suggestions`)).body.some((s: any) => s.name === "Milo Hart"), "and isn't suggested as someone new");
});

test("a former name nobody was ever paid under is free again, and only for its new owner", async () => {
  assert.equal((await add("Otis Kane")).status, 200);
  assert.equal((await rename(await idOf("Otis Kane"), "Otis Crane")).status, 200); // a typing mistake, put right
  assert.equal((await add("Otis Kane")).status, 200);
  await sheet("April", ["Otis Kane"], ["2026-04-06"]);
  assert.deepEqual(await statements("Otis Kane"), ["April"]);
  assert.deepEqual(await statements("Otis Crane"), [], "not the person who once had that name by mistake");
  assert.equal((await call("DELETE", `${S()}/employees/${await idOf("Otis Kane")}`)).status, 200);
  assert.deepEqual(await statements("Otis Crane"), [], "nor after the new owner has left");
  // Whose name it is depends on the timesheet, even when both of them have been paid under it.
  const people = [{ id: "a", name: "New", formerNames: ["Old"], formerSheets: { old: ["t1"] } }, { id: "b", name: "old" }];
  assert.deepEqual(["t1", "t2"].map((id) => ownerOf("Old", { id }, people)?.person.id), ["a", "b"]);
  assert.deepEqual(ownerOf("OLD", { id: "t2" }, people.slice(0, 1)), { person: people[0], sure: false });
  assert.equal(ownerOf("Nobody", { id: "t1" }, people), null);
});

test("importing names says who needs a decision and who can't be added; nobody is skipped silently", async () => {
  const r = await call("POST", `${S()}/employees/import`, { names: ["Nils Berg", "Pam Ode", "Milo Hart", "Lena Frost"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.created.map((e: any) => e.name), ["Pam Ode"]);
  assert.deepEqual(r.body.needsDecision, [{ name: "Nils Berg", from: "finalized timesheets" }]);
  assert.deepEqual(r.body.skipped.map((s: any) => s.name), ["Milo Hart", "Lena Frost"]);
  assert.match(r.body.skipped[0].message, /Milo Harte/);
  assert.match(r.body.skipped[1].message, /already in the list/);
  const yes = await call("POST", `${S()}/employees/import`, { names: ["Nils Berg"], samePerson: ["Nils Berg"] });
  assert.deepEqual([yes.body.created.map((e: any) => e.name), yes.body.needsDecision, yes.body.skipped], [["Nils Berg"], [], []]);
  assert.deepEqual(await statements("Nils Berg"), ["January"]);
});

test("importing: a name that is too long doesn't stop the others", async () => {
  const long = "Anastasia ".repeat(9).trim();
  const r = await call("POST", `${S()}/employees/import`, { names: [long, "Xan Poe"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.created.map((e: any) => e.name), ["Xan Poe"]);
  assert.deepEqual(r.body.skipped, [{ name: long, message: "This name is longer than 80 characters." }]);
});

test("importing the people of a timesheet that was just made: only earlier history needs a decision", async () => {
  const id = await sheet("Just made", ["Una Reyes", "Lena B Frost", "Vic Olsen"], ["2026-07-06"], false);
  await sheet("Older", ["Vic Olsen"], ["2026-06-29"], false);
  const names = ["Una Reyes", "Vic Olsen"];
  assert.deepEqual((await call("POST", `${S()}/employees/import`, { names })).body.needsDecision.map((n: any) => n.name), names);
  const r = await call("POST", `${S()}/employees/import`, { names, timesheetId: id });
  assert.deepEqual([r.body.created.map((e: any) => e.name), r.body.needsDecision], [["Una Reyes"], [{ name: "Vic Olsen", from: "timesheets" }]]);
});

test("going back to a former name asks when the name has been on a timesheet since", async () => {
  assert.equal((await add("Rosa Klein")).status, 200);
  const id = await idOf("Rosa Klein");
  await sheet("Hers", ["Rosa Klein"], ["2026-07-06"]);
  assert.equal((await rename(id, "Rosa Kline")).status, 200);
  assert.equal((await rename(id, "Rosa Klein")).status, 200, "only her own pay under it: no question");
  assert.equal((await rename(id, "Rosa Kline")).status, 200);
  await sheet("Somebody's", ["Rosa Klein"], ["2026-07-13"], false);
  assert.equal((await rename(id, "Rosa Klein")).body.code, "pay_history");
  assert.equal((await rename(id, "Rosa Klein", { samePerson: true })).status, 200);
});

test("every refusal is short enough to read before it's gone", async () => {
  const said: string[] = [];
  const names = ["Tom B Reed", "Tom C Reed"];
  assert.equal((await add("Tom A Reed")).status, 200);
  const id = await idOf("Tom A Reed");
  await sheet("Tom", ["Tom A Reed", "Zed Q Marsh"], ["2026-08-03"]);
  assert.equal((await rename(id, names[0])).status, 200);
  for (const r of [
    await add("Tom A Reed"), await add("Zed Q Marsh"),
    await call("POST", `${S()}/pay/advances`, { employee: "Tom A Reed", amount: 10, date: "2026-08-03", mode: "periods", periods: 1 }),
    await call("PATCH", `/api/timesheets/${await sheet("Later", ["Tom A Reed"], ["2026-08-10"], false)}`, { status: "final" }),
  ]) { assert.equal(r.status, 409); said.push(r.body.error); }
  assert.equal((await call("DELETE", `${S()}/employees/${id}`)).status, 200);
  said.push((await add("Tom A Reed")).body.error);
  assert.match(said.at(-1)!, /If this is the same person, add them as Tom B Reed/);
  for (const s of said) assert.ok(s.replace(/^Not finalized\. /, "").split(/\s+/).filter((w) => w !== "/").length <= 32, `${s.split(/\s+/).length} words: ${s}`);
});

test("people already on the list keep their own statements and are never asked", async () => {
  const id = await idOf("Pam Ode");
  await sheet("May", ["Pam Ode"], ["2026-05-04"]);
  for (const patch of [{ role: "Cook" }, { active: false }, { active: true }, { name: "PAM Ode" }]) {
    const r = await call("PUT", `${S()}/employees/${id}`, { name: "Pam Ode", ...patch });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.deepEqual(await statements("PAM Ode"), ["May"]);
});

test("only someone who manages employees can say it's the same person, and it's on record", async () => {
  await call("POST", "/api/users", { username: "viewer1", password: "password-123", role: "viewer" });
  const viewer = cookieOf(await call("POST", "/api/auth/login", { username: "viewer1", password: "password-123" }, ""));
  await sheet("June", ["Quin Dale"], ["2026-06-01"]);
  assert.equal((await call("POST", `${S()}/employees`, { name: "Quin Dale", samePerson: true }, viewer)).status, 403);
  assert.equal((await add("Quin Dale", { samePerson: true })).status, 200);
  const { flushAudit } = await import("../server/audit");
  await flushAudit();
  const log = await call("GET", "/api/audit?action=employee.create");
  assert.ok(log.body.entries.some((e: any) => /Quin Dale.*confirmed as the same person/.test(e.detail)), JSON.stringify(log.body.entries));
});
