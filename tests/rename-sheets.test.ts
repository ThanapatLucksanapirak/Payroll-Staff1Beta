// After a rename, every timesheet that still has the old name: reopened, copied, restored,
// open in another tab, imported later, saved by the app's first version, or closed at the
// very same moment. The person's rate, standing items and advances apply exactly once, the
// amount on screen is the amount locked, and a name that can't be placed stops the finalize.
// Runs a real server on a temporary SQLite database. Everyone here is invented.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { computePayroll } from "../shared/engine";
import { computeTimesheet, syncPayExtras, ytdStatementMap } from "../shared/payExtras";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-rename-sheets-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.KIOSK_HOST;

let base = "";
let server: Server;
let admin = "";
let store: any;
let categories: any[] = [];
let pinNo = 5200;
/** What Rename / merge on the Shifts tab does to an open timesheet. */
let renameOnSheet: (doc: any, from: string, to: string, savedRates?: any[]) => any;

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
async function ok(method: string, url: string, body?: unknown, cookie = admin): Promise<any> {
  const r = await call(method, url, body, cookie);
  assert.equal(r.status, 200, `${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const cookieOf = (r: { headers: Headers }) => (r.headers.get("set-cookie") ?? "").split(";")[0];

const hourly = (name: string, hourlyRate: number) => ({
  name, categoryId: "custom", payBasis: "hourly", fullDayRate: 0, halfDayRate: 0, hourlyRate, isNetPay: true, excluded: false, adjustments: {}, bonuses: [], deductions: [],
});
/** Eight hours a day on each date. */
const days = (name: string, dates: string[]) => dates.map((date) => ({ id: `s-${name}-${date}`, employee: name, date, start: 540, end: 1020, breakMinutes: 0, role: "", source: "csv", note: "" }));
const sheet = (siteId: string, label: string, shifts: any[], employees: any[], extra: Record<string, unknown> = {}) => ({
  siteId, label, filename: `${label}.csv`, source: "csv", status: "draft", notes: "", periodStart: "", periodEnd: "", rules: { timezone: "UTC" }, shifts, employees, manualEmployees: [], ...extra,
});

/** A new location, so each test has its own staff list and pay records. */
async function place(name: string) {
  const id = (await ok("POST", "/api/sites", { name, timeSource: "both", rules: { timezone: "UTC" } })).id as string;
  const S = `/api/sites/${id}`;
  await ok("PUT", `${S}/portal`, { enabled: true });
  return {
    id, S,
    add: async (who: string, more = {}) => (await ok("POST", `${S}/employees`, { name: who, ...more })).id as string,
    rename: (who: string, to: string, more = {}) => ok("PUT", `${S}/employees/${who}`, { name: to, ...more }),
    make: async (label: string, shifts: any[], employees: any[], extra = {}) => (await ok("POST", "/api/timesheets", { doc: sheet(id, label, shifts, employees, extra) })).id as string,
    advances: () => ok("GET", `${S}/pay/advances`) as Promise<any[]>,
    /** 15 an hour until 8 January, then 20; a 10 uniform deduction; 200 owed, 50 taken back each period. */
    pay: async (who: string) => {
      await ok("PUT", `${S}/pay/rates`, { effectiveFrom: "", entries: [hourly(who, 15)] });
      await ok("PUT", `${S}/pay/rates`, { effectiveFrom: "2026-01-08", entries: [hourly(who, 20)] });
      await ok("PUT", `${S}/pay/settings`, { recurring: [{ id: "u", employee: who, kind: "deduction", description: "Uniform", amount: 10 }] });
      await ok("POST", `${S}/pay/advances`, { employee: who, amount: 200, date: "2026-01-01", mode: "per_period", perPeriod: 50 });
    },
    /** Labels of the pay statements this person sees, and how to open one. */
    portal: async (who: string, name: string) => {
      const pin = String(++pinNo);
      await ok("PUT", `${S}/employees/${who}`, { pin });
      const r = await call("POST", "/api/portal/login", { siteId: id, name, pin }, "");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const me = cookieOf(r);
      return { list: await ok("GET", "/api/portal/statements", undefined, me) as any[], open: (t: string) => ok("GET", `/api/portal/statements/${t}`, undefined, me) };
    },
  };
}
const get = (id: string) => ok("GET", `/api/timesheets/${id}`);
const close = (id: string) => call("PATCH", `/api/timesheets/${id}`, { status: "final" });
/** Everyone's locked pay on a finalized timesheet: [name, amount]. */
const locked = async (id: string) => (await get(id)).doc.paidResult.employees.map((e: any) => [e.name, e.totalPay]);
const raw = (id: string) => store.db.prepare("select * from recent_uploads where id = ?").get(id);
const JAN = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"];
const DAILY_AND_EXTRAS = 3 * 8 * 15 + 2 * 8 * 20 - 10 - 50; // 620

/** What the workspace does with an open timesheet: fetch the pay records for it and work out the pay. */
async function onScreen(id: string, doc: any) {
  const ctx = await ok("GET", `/api/sites/${doc.siteId}/pay/context?timesheetId=${id}`);
  const b = computePayroll({ shifts: doc.shifts, employees: doc.employees, manualEmployees: doc.manualEmployees, categories, rules: doc.rules });
  const synced = syncPayExtras(doc, ctx, { start: b.periodStart || doc.periodStart, end: b.periodEnd || doc.periodEnd });
  return { doc: synced, total: computeTimesheet(synced, categories).totals.totalPay };
}

before(async () => {
  const express = (await import("express")).default;
  const { createServer } = await import("node:http");
  const routes = await import("../server/routes");
  const { db, initDatabase } = await import("../server/db");
  await initDatabase();
  store = await db();
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  routes.registerRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const code = (await import("../server/auth")).getSetupCode();
  admin = cookieOf(await call("POST", "/api/auth/setup", { username: "owner", password: "correct horse", setupCode: code }, ""));
  categories = (await ok("GET", "/api/bootstrap")).categories;
  // The tab needs just enough of a browser page to load.
  const page = { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
  Object.assign(globalThis, { window: { ...page, setTimeout, clearTimeout, location: { protocol: "http:", href: "http://x/" } } });
  renameOnSheet = ((await import("../client/src/components/workspace/ShiftsTab")) as any).renameOnSheet;
  delete (globalThis as any).window;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("reopened after a rename and closed again: the same 620, and the repayment stays recorded", async () => {
  const p = await place("Reopen");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const jan = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  assert.equal((await close(jan)).status, 200);
  assert.deepEqual(await locked(jan), [["Kara Holm", DAILY_AND_EXTRAS]]);
  const paid = raw(jan);
  await p.rename(kara, "Kara Lund");
  assert.deepEqual(raw(jan), paid, "finalized: byte for byte the same");
  assert.deepEqual(await locked(jan), [["Kara Holm", DAILY_AND_EXTRAS]], "and shown as it was paid");

  await ok("POST", `/api/timesheets/${jan}/reopen`, { reason: "Add a note" });
  const open = await get(jan);
  assert.deepEqual([...new Set(open.doc.shifts.map((s: any) => s.employee))], ["Kara Lund"], "opened with the name she has now");
  const screen = await onScreen(jan, open.doc);
  assert.equal(screen.total, DAILY_AND_EXTRAS);
  await ok("PUT", `/api/timesheets/${jan}`, { doc: { ...screen.doc, notes: "Checked", status: "final" }, baseUpdatedAt: open.updatedAt });
  assert.deepEqual(await locked(jan), [["Kara Lund", DAILY_AND_EXTRAS]]);
  assert.deepEqual((await p.advances()).map((a) => [a.employee, a.repaid]), [["Kara Lund", 50]]);

  // The same from the list, without opening it.
  await ok("POST", `/api/timesheets/${jan}/reopen`, { reason: "Once more" });
  assert.equal((await close(jan)).status, 200);
  assert.deepEqual(await locked(jan), [["Kara Lund", DAILY_AND_EXTRAS]]);
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [50]);
});

test("open in another tab during a rename: kept, closed, and the amount on screen is the amount locked", async () => {
  const p = await place("Two tabs");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const id = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  const tab = await get(id);
  tab.doc = (await onScreen(id, tab.doc)).doc;
  await p.rename(kara, "Kara Lund");
  // Typing goes on in the old tab, then "Keep mine", then the pay records are fetched again.
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...tab.doc, notes: "typed" }, baseUpdatedAt: tab.updatedAt, force: true });
  const screen = await onScreen(id, { ...tab.doc, notes: "typed" });
  assert.equal(screen.total, DAILY_AND_EXTRAS, "the old tab still shows the right pay");
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...screen.doc, status: "final" }, force: true });
  assert.deepEqual(await locked(id), [["Kara Lund", screen.total]]);
  assert.equal((await get(id)).doc.notes, "typed");
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [50]);
});

test("a copy, and a draft restored from the Trash, pay the same after a rename", async () => {
  const p = await place("Copies");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const jan = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  assert.equal((await close(jan)).status, 200);
  const feb = await p.make("Feb", days("Kara Holm", ["2026-02-02"]), [hourly("Kara Holm", 20)]);
  await ok("DELETE", `/api/timesheets/${feb}`);
  await p.rename(kara, "Kara Lund");

  const copy = (await ok("POST", `/api/timesheets/${jan}/duplicate`)).id;
  assert.equal((await close(copy)).status, 200);
  assert.deepEqual(await locked(copy), [["Kara Lund", DAILY_AND_EXTRAS]]);
  await ok("POST", `/api/timesheets/${feb}/restore`);
  assert.equal((await close(feb)).status, 200);
  assert.deepEqual(await locked(feb), [["Kara Lund", 8 * 20 - 10 - 50]]);
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [150], "50 each time");

  // Renamed once more: January, still finalized under her first name, finds her all the same.
  await p.rename(kara, "Kara Lind");
  await ok("POST", `/api/timesheets/${jan}/reopen`, { reason: "Check" });
  assert.equal((await close(jan)).status, 200);
  assert.deepEqual(await locked(jan), [["Kara Lind", DAILY_AND_EXTRAS]]);
  assert.deepEqual((await p.advances()).map((a) => [a.employee, a.repaid]), [["Kara Lind", 150]]);
});

test("hours that come in later under the old name: the finalize stops and says what to do", async () => {
  const p = await place("Later import");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  await p.rename(kara, "Kara Lund");
  const mar = await p.make("Mar", days("Kara Holm", ["2026-03-02"]), [hourly("Kara Holm", 20)]);
  const r = await close(mar);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, "Not finalized. Kara Holm was renamed to Kara Lund. On the Shifts tab, use Rename / merge: pick Kara Lund for the same person, or a slightly different name for someone else.");
  assert.equal((await get(mar)).doc.status, "draft");
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [0]);

  // "Mark as final" in the workspace saves the whole timesheet: what was typed isn't lost.
  const open = await get(mar);
  const w = await call("PUT", `/api/timesheets/${mar}`, { doc: { ...open.doc, notes: "typed", status: "final" }, baseUpdatedAt: open.updatedAt });
  assert.deepEqual([w.status, w.body.locked], [409, true]);
  assert.match(w.body.error, /saved as a draft/);
  const after = await get(mar);
  assert.deepEqual([after.doc.status, after.doc.notes], ["draft", "typed"]);

  // Rename / merge on the Shifts tab, and it closes with her records, once.
  const fixed = renameOnSheet(after.doc, "Kara Holm", "Kara Lund");
  const screen = await onScreen(mar, fixed);
  await ok("PUT", `/api/timesheets/${mar}`, { doc: { ...screen.doc, status: "final" }, baseUpdatedAt: after.updatedAt });
  assert.deepEqual(await locked(mar), [["Kara Lund", 8 * 20 - 10 - 50]]);
  assert.equal(screen.total, 8 * 20 - 10 - 50);
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [50]);

  // Saved as final in one go (an API client): refused, and nothing is made.
  const count = (await ok("GET", "/api/timesheets")).length;
  assert.equal((await call("POST", "/api/timesheets", { doc: sheet(p.id, "Apr", days("Kara Holm", ["2026-04-06"]), [hourly("Kara Holm", 20)], { status: "final" }) })).status, 409);
  assert.equal((await ok("GET", "/api/timesheets")).length, count);
});

test("a timesheet with both names stops too, instead of paying her twice", async () => {
  const p = await place("Both names");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const id = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  const tab = await get(id);
  await p.rename(kara, "Kara Lund");
  // An old tab pulls the time clock again: the same day, now under her new name.
  const doc = { ...tab.doc, shifts: [...tab.doc.shifts, { ...days("Kara Lund", ["2026-01-09"])[0] }], employees: [...tab.doc.employees, hourly("Kara Lund", 20)] };
  const r = await call("PUT", `/api/timesheets/${id}`, { doc: { ...doc, status: "final" }, baseUpdatedAt: tab.updatedAt });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Kara Holm was renamed to Kara Lund\./);
  assert.equal((await close(id)).status, 409);
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [0]);
  // It is her: joined, and the day both of them had counts once.
  const cur = await get(id);
  const screen = await onScreen(id, renameOnSheet(cur.doc, "Kara Holm", "Kara Lund"));
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...screen.doc, status: "final" }, baseUpdatedAt: cur.updatedAt });
  assert.deepEqual([await locked(id), screen.total], [[["Kara Lund", DAILY_AND_EXTRAS]], DAILY_AND_EXTRAS]);
});

test("a refused finalize never says two names are one person, and either way out pays right", async () => {
  // Maria Lopez becomes Maria A Lopez because a second Maria Lopez started. The second one's
  // hours are then imported into the draft that was open.
  const setUp = async (n: number) => {
    const p = await place(`Marias ${n}`);
    const first = await p.add("Maria Lopez");
    await ok("PUT", `${p.S}/pay/rates`, { effectiveFrom: "", entries: [hourly("Maria Lopez", 20)] });
    const id = await p.make("Week", days("Maria Lopez", ["2026-01-05", "2026-01-06"]), [hourly("Maria Lopez", 20)]);
    await p.rename(first, "Maria A Lopez");
    const tab = await get(id);
    const doc = { ...tab.doc, shifts: [...tab.doc.shifts, { ...days("Maria Lopez", ["2026-01-07"])[0], id: "imported" }], employees: [...tab.doc.employees, hourly("Maria Lopez", 16)] };
    await ok("PUT", `/api/timesheets/${id}`, { doc, baseUpdatedAt: tab.updatedAt });
    const r = await close(id);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /Maria Lopez was renamed to Maria A Lopez\. .*Rename \/ merge.*Maria A Lopez for the same person, or a slightly different name for someone else/);
    assert.doesNotMatch(r.body.error, /are the same person/);
    return { p, id, cur: await get(id) };
  };
  const finish = async (id: string, cur: any, to: string) => {
    const screen = await onScreen(id, renameOnSheet(cur.doc, "Maria Lopez", to));
    await ok("PUT", `/api/timesheets/${id}`, { doc: { ...screen.doc, status: "final" }, baseUpdatedAt: cur.updatedAt });
    return Object.fromEntries(await locked(id));
  };
  const two = await setUp(1);
  assert.deepEqual(await finish(two.id, two.cur, "Maria L Lopez"), { "Maria A Lopez": 320, "Maria L Lopez": 128 }, "someone else");
  const one = await setUp(2);
  assert.deepEqual(await finish(one.id, one.cur, "Maria A Lopez"), { "Maria A Lopez": 480 }, "the same person");
});

test("hours that replace hers under the old name aren't taken for hers", async () => {
  for (const [n, atOnce] of [[1, false], [2, true]] as const) {
    const p = await place(`Replaced ${n}`);
    const first = await p.add("Maria Lopez");
    await ok("PUT", `${p.S}/pay/rates`, { effectiveFrom: "", entries: [hourly("Maria Lopez", 20)] });
    const id = await p.make("Week", days("Maria Lopez", ["2026-01-05"]), [hourly("Maria Lopez", 20)]);
    await p.rename(first, "Maria A Lopez");
    const tab = await get(id);
    // Her own shift is deleted and the second Maria's comes in, before the next save.
    const doc = { ...tab.doc, shifts: [{ ...days("Maria Lopez", ["2026-01-07"])[0], id: "imported" }], employees: [hourly("Maria Lopez", 16)] };
    if (!atOnce) await ok("PUT", `/api/timesheets/${id}`, { doc, baseUpdatedAt: tab.updatedAt });
    const r = atOnce ? await call("PUT", `/api/timesheets/${id}`, { doc: { ...doc, status: "final" }, baseUpdatedAt: tab.updatedAt }) : await close(id);
    assert.equal(r.status, 409, `${atOnce ? "one save" : "two saves"}: ${JSON.stringify(r.body)}`);
    assert.deepEqual((await get(id)).doc.shifts.map((s: any) => s.employee), ["Maria Lopez"]);
  }
});

test("a name that is only typed in, not clocked: the same action reaches it", async () => {
  const p = await place("Salaried");
  const sal = await p.add("Sal Aried");
  await ok("PUT", `${p.S}/pay/settings`, { recurring: [{ id: "u", employee: "Sal Aried", kind: "deduction", description: "Uniform", amount: 25 }] });
  await p.rename(sal, "Sal Baried");
  const id = await p.make("Month", [], [], { manualEmployees: [{ id: "m", name: "Sal Aried", payMode: "lump_sum", lumpSum: 900 }], periodStart: "2026-01-01", periodEnd: "2026-01-31" });
  assert.match((await close(id)).body.error, /Sal Aried was renamed to Sal Baried/);
  const cur = await get(id);
  const screen = await onScreen(id, renameOnSheet(cur.doc, "Sal Aried", "Sal Baried"));
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...screen.doc, status: "final" }, baseUpdatedAt: cur.updatedAt });
  assert.deepEqual([await locked(id), screen.total], [[["Sal Baried", 875]], 875]);
});

test("changed to the name that has the saved rate, someone without a rate gets it", async () => {
  const p = await place("Rate");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  await p.rename(kara, "Kara Lund");
  // The import found no saved rate for the old name, so it is blank.
  const id = await p.make("Mar", days("Kara Holm", ["2026-03-02"]), [hourly("Kara Holm", 0)]);
  const cur = await get(id);
  const rates = await ok("GET", `${p.S}/wages`);
  const screen = await onScreen(id, renameOnSheet(cur.doc, "Kara Holm", "Kara Lund", rates));
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...screen.doc, status: "final" }, baseUpdatedAt: cur.updatedAt });
  assert.deepEqual([await locked(id), screen.total], [[["Kara Lund", 8 * 20 - 10 - 50]], 100]);
  // A rate typed on this timesheet stays, and so does one that is there already when two are joined.
  const typed = sheet(p.id, "x", days("Kara Holm", ["2026-03-02"]), [hourly("Kara Holm", 33)]);
  assert.deepEqual(renameOnSheet(typed, "Kara Holm", "Kara Lund", rates).employees.map((e: any) => [e.name, e.hourlyRate]), [["Kara Lund", 33]]);
  const both = sheet(p.id, "x", [...days("Kara Holm", ["2026-03-02"]), ...days("Kara Lund", ["2026-03-03"])], [hourly("Kara Holm", 0), hourly("Kara Lund", 21)]);
  assert.deepEqual(renameOnSheet(both, "Kara Holm", "Kara Lund", rates).employees.map((e: any) => [e.name, e.hourlyRate]), [["Kara Lund", 21]]);
});

test("renamed twice while a tab shows the name in between: nobody else can be given that name", async () => {
  const p = await place("In between");
  const ann = await p.add("Ann Poe");
  await ok("PUT", `${p.S}/pay/rates`, { effectiveFrom: "", entries: [hourly("Ann Poe", 20)] });
  const id = await p.make("Week", days("Ann Poe", ["2026-01-05"]), [hourly("Ann Poe", 20)]);
  await p.rename(ann, "Bea Poe");
  const tab = await get(id);
  assert.equal(tab.doc.shifts[0].employee, "Bea Poe");
  await p.rename(ann, "Cat Poe");
  const hire = await call("POST", `${p.S}/employees`, { name: "Bea Poe" });
  assert.deepEqual([hire.status, hire.body.code], [409, "former_name"], JSON.stringify(hire.body));
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...tab.doc, notes: "typed" }, baseUpdatedAt: tab.updatedAt });
  assert.equal((await close(id)).status, 200);
  assert.deepEqual(await locked(id), [["Cat Poe", 160]]);
});

test("a name on a timesheet in the Trash is asked about before someone new gets it", async () => {
  const p = await place("Trash");
  const id = await p.make("Week", days("Gus Orr", ["2026-01-05"]), [hourly("Gus Orr", 20)]);
  await ok("DELETE", `/api/timesheets/${id}`);
  const hire = await call("POST", `${p.S}/employees`, { name: "Gus Orr" });
  assert.deepEqual([hire.status, hire.body.code], [409, "pay_history"], JSON.stringify(hire.body));
  assert.match(hire.body.error, /a timesheet in the Trash/);
  assert.deepEqual((await ok("POST", `${p.S}/employees/import`, { names: ["Gus Orr"] })).needsDecision, [{ name: "Gus Orr", from: "a timesheet in the Trash" }]);
  assert.equal((await call("POST", `${p.S}/employees`, { name: "Gus Orr", samePerson: true })).status, 200);
});

test("a database hiccup right after a finalize: the advance repayment is still recorded", async () => {
  const p = await place("Hiccup");
  await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const id = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  const setSetting = store.setSetting.bind(store);
  let failed = 0;
  store.setSetting = async (key: string, value: string) => { if (key === `pay:advances:${p.id}` && !failed++) throw new Error("connection lost"); return setSetting(key, value); };
  try { assert.equal((await close(id)).status, 200); } finally { delete store.setSetting; }
  assert.equal(failed, 2, "failed once, then saved");
  assert.deepEqual((await p.advances()).map((a) => a.repaid), [50]);
});

test("the check for pay history reads each timesheet once, and again only when it changed", async () => {
  const p = await place("Speed");
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await p.make(`T${i}`, days(`Worker ${"ABCDEF"[i]}`, ["2026-01-05"]), []));
  // Saved a while ago.
  store.db.prepare("update recent_uploads set updated_at = '2026-01-06T00:00:00.000Z' where site_id = ?").run(p.id);
  const read: string[] = [];
  const getTimesheet = store.getTimesheet.bind(store);
  store.getTimesheet = async (id: string) => { read.push(id); return getTimesheet(id); };
  const hire = async (name: string) => { read.length = 0; const r = await call("POST", `${p.S}/employees`, { name }); return [r.status, new Set(read).size]; };
  try {
    assert.deepEqual(await hire("New One"), [200, 6]);
    assert.deepEqual(await hire("New Two"), [200, 0], "nothing changed: nothing is read again");
    // One timesheet changes, twice within the same moment: neither change is ever missed.
    const doc = (await get(ids[3])).doc;
    const moment = new Date().toISOString();
    for (const name of ["Late Lara", "Late Lars"]) {
      await ok("PUT", `/api/timesheets/${ids[3]}`, { doc: { ...doc, shifts: days(name, ["2026-01-05"]), employees: [] }, force: true });
      store.db.prepare("update recent_uploads set updated_at = ? where id = ?").run(moment, ids[3]);
      assert.deepEqual(await hire(name), [409, 1], name);
    }
    assert.equal((await hire("Worker D"))[0], 200, "a name that is gone from it is free again");
    // Finalized, thrown away and restored are changes too.
    assert.equal((await close(ids[5])).status, 200);
    assert.match((await call("POST", `${p.S}/employees`, { name: "Worker F" })).body.error, /finalized timesheets/);
    await ok("DELETE", `/api/timesheets/${ids[0]}`);
    assert.match((await call("POST", `${p.S}/employees`, { name: "Worker A" })).body.error, /in the Trash/);
    await ok("DELETE", `/api/timesheets/${ids[0]}?permanent=1`);
    assert.equal((await hire("Worker A"))[0], 200, "and one that is gone for good no longer counts");
    // Opening the Employees page reads them ahead, once.
    const q = await place("Speed 2");
    await q.make("T", days("Worker Z", ["2026-01-05"]), []);
    store.db.prepare("update recent_uploads set updated_at = '2026-01-06T00:00:00.000Z' where site_id = ?").run(q.id);
    read.length = 0;
    for (let i = 0; i < 2; i++) { await ok("GET", `${q.S}/employees`); await new Promise((r) => setTimeout(r, 50)); }
    assert.equal(read.length, 1);
    assert.equal((await call("POST", `${q.S}/employees`, { name: "Worker Z" })).status, 409);
    assert.equal(read.length, 1);
  } finally { delete store.getTimesheet; }
});

test("pay records can't be saved under a name that was changed, where nothing would ever use them", async () => {
  const p = await place("Records");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const page = (await ok("GET", `${p.S}/pay/settings`)).recurring; // a settings page opened before the rename
  await p.rename(kara, "Kara Lund");
  for (const [method, url, body] of [
    ["POST", "/pay/advances", { employee: "Kara Holm", amount: 60, date: "2026-02-01", mode: "periods", periods: 2 }],
    ["PUT", "/pay/settings", { recurring: page }],
    ["PUT", "/pay/rates", { effectiveFrom: "", entries: [hourly("kara  holm", 25)] }],
  ] as const) {
    const r = await call(method, `${p.S}${url}`, body);
    assert.equal(r.status, 409, `${url}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /was renamed to Kara Lund/i);
  }
  assert.deepEqual((await ok("GET", `${p.S}/pay/settings`)).recurring.map((x: any) => [x.employee, x.amount]), [["Kara Lund", 10]]);
  assert.deepEqual((await ok("GET", `${p.S}/wages`)).map((x: any) => [x.name, x.hourlyRate]), [["Kara Lund", 20]]);
  assert.equal((await p.advances()).length, 1);
  // Other changes to the settings still go through.
  await ok("PUT", `${p.S}/pay/settings`, { recurring: [{ ...page[0], employee: "Kara Lund", amount: 12 }, { id: "v", employee: "Someone New", kind: "bonus", description: "Phone", amount: 5 }] });
});

test("renamed, then removed before payroll: her hours and her records are under one name", async () => {
  const p = await place("Removed");
  const mia = await p.add("Mia Orr");
  await p.pay("Mia Orr");
  const jan = await p.make("Jan", days("Mia Orr", JAN), [hourly("Mia Orr", 20)]);
  assert.equal((await close(jan)).status, 200);
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  for (const [type, at] of [["in", "09:00"], ["out", "17:00"]]) await ok("POST", `${p.S}/punches`, { employeeId: mia, type, at: `${day}T${at}:00.000Z`, note: "seed" });
  await p.rename(mia, "Mia Carr");
  await ok("DELETE", `${p.S}/employees/${mia}`);

  const shifts = (await ok("GET", `${p.S}/punches/shifts?start=${day}&end=${day}`)).shifts;
  assert.deepEqual(shifts.map((s: any) => s.employee), ["Mia Carr"]);
  const rates = (await ok("GET", `${p.S}/wages`)).filter((w: any) => w.name === "Mia Carr");
  assert.equal(rates[0].hourlyRate, 20);
  const last = await p.make("Last pay", shifts, rates);
  assert.equal((await close(last)).status, 200);
  assert.deepEqual(await locked(last), [["Mia Carr", 8 * 20 - 10 - 50]]);

  // Her January timesheet, reopened after she left.
  await ok("POST", `/api/timesheets/${jan}/reopen`, { reason: "Check" });
  assert.equal((await close(jan)).status, 200);
  assert.deepEqual(await locked(jan), [["Mia Carr", DAILY_AND_EXTRAS]]);
  // A new hire can't be given either of her names as if they were free.
  assert.equal((await call("POST", `${p.S}/employees`, { name: "Mia Orr", samePerson: true })).body.code, "former_name");
  assert.equal((await call("POST", `${p.S}/employees`, { name: "Mia Carr" })).body.code, "pay_history");
  // Mia herself, hired again: all her statements are back.
  const back = await p.add("Mia Carr", { samePerson: true });
  assert.deepEqual((await p.portal(back, "Mia Carr")).list.map((s) => s.label).sort(), ["Jan", "Last pay"]);
});

test("a payroll saved by the app's first version isn't rewritten by a rename", async () => {
  const p = await place("First version");
  const olga = await p.add("Olga Prim");
  const v1Days = ["1/5/26", "1/6/26", "1/7/26"].map((date) => ({ date, dayOfWeek: "", clockIn: "11:00 AM", clockOut: "9:00 PM", status: "Full Day", dayRate: 120, pay: 120, docked: 0 }));
  v1Days[2] = { ...v1Days[2], pay: 100, docked: 20, note: "late" } as any;
  const id = randomUUID();
  await store.importAll({ settings: [], timesheets: [{
    id, filename: "jan.csv", custom_label: "January, paid", period_start: "1/5/26", period_end: "1/7/26", employee_count: 1, total_pay: 340, csv_data: null, site_id: p.id, meta_json: null, created_at: "2026-01-08T00:00:00.000Z",
    result_json: { employees: [{ name: "Olga Prim", fullDays: 3, halfDays: 0, days: v1Days, totalPay: 340, fullDayRate: 120, checkNumber: "1041" }], totalNetPay: 340, grandTotal: 340, notes: "Check 1041" },
    wages_json: [{ name: "Olga Prim", fullDayRate: 120, halfDayRate: 60 }], manual_employees_json: [],
  }] });
  const before = raw(id);
  const seen = await get(id);
  assert.equal((await call("POST", `${p.S}/employees`, { name: "Olga Prim" })).status, 409);
  await p.rename(olga, "Olga Prym");
  assert.deepEqual(raw(id), before, "byte for byte the same, 340 and the check number included");
  // Still hers: it opens with her name now, and otherwise as before.
  const now = await get(id);
  assert.equal(now.legacy, true);
  assert.deepEqual(now.doc.employees.map((e: any) => [e.name, e.fullDayRate]), [["Olga Prym", 120]]);
  assert.deepEqual(now.doc.shifts.map((s: any) => [s.employee, s.date, s.start, s.end]), seen.doc.shifts.map((s: any) => ["Olga Prym", s.date, s.start, s.end]));
  const taken = await call("POST", `${p.S}/employees`, { name: "Olga Prim", samePerson: true });
  assert.equal(taken.body.code, "former_name", "and nobody new can take the name it was paid under");
  assert.deepEqual(raw(id), before);
});

test("a former name only reaches the pay that was really theirs", async () => {
  const p = await place("Two Marias");
  const maria = await p.add("Maria Lopez");
  const jan = await p.make("Jan", days("Maria Lopez", ["2026-01-05"]), [hourly("Maria Lopez", 20)]);
  assert.equal((await close(jan)).status, 200);
  await p.rename(maria, "Maria A Lopez");
  // The other Maria isn't on the staff list. Paid under the bare name by the live version, after a rollback:
  const { id: _id, created_at: _c, ...row } = await store.getTimesheet(jan);
  await store.insertTimesheet({ ...row, custom_label: "Feb, the other Maria", period_start: "2026-02-02", period_end: "2026-02-02" });
  const me = await p.portal(maria, "Maria A Lopez");
  assert.deepEqual(me.list.map((s) => s.label), ["Jan"]);
  // In this version, a finalize under the bare name stops; a slightly different name goes through.
  const mar = await p.make("Mar", days("Maria Lopez", ["2026-03-02"]), [hourly("Maria Lopez", 20)]);
  assert.equal((await close(mar)).status, 409);
  const other = await p.make("Mar 2", days("Maria B Lopez", ["2026-03-02"]), [hourly("Maria B Lopez", 20)]);
  assert.equal((await close(other)).status, 200);
  assert.deepEqual((await p.portal(maria, "Maria A Lopez")).list.map((s) => s.label), ["Jan"]);
});

test("a former name saved without that information still loads, and covers what was made before it changed", async () => {
  const p = await place("Older record");
  const ines = await p.add("Ines Roth");
  const jan = await p.make("Jan", days("Ines Roth", ["2026-01-05"]), [hourly("Ines Roth", 20)]);
  assert.equal((await close(jan)).status, 200);
  await p.rename(ines, "Ines Rothe");
  const key = `employees:${p.id}`;
  const d = JSON.parse(await store.getSetting(key));
  assert.ok(Array.isArray(d.employees) && typeof d.salt === "string", "the shape the live version reads");
  assert.deepEqual(d.employees[0].formerNames, ["Ines Roth"]);
  delete d.employees[0].formerSheets;
  await store.setSetting(key, JSON.stringify(d));
  (await import("../server/employees")).invalidateEmployeeCache();
  const row = await store.getTimesheet(jan);
  await store.insertTimesheet({ ...row, id: undefined, custom_label: "Later, someone else", created_at: new Date(Date.now() + 60_000).toISOString() });
  assert.deepEqual((await p.portal(ines, "Ines Rothe")).list.map((s) => s.label), ["Jan"]);
});

test("the year to date on a printed statement matches the staff portal, under either name", async () => {
  const p = await place("Year to date");
  const kara = await p.add("Kara Holm");
  await p.pay("Kara Holm");
  const jan = await p.make("Jan", days("Kara Holm", JAN), [hourly("Kara Holm", 20)]);
  assert.equal((await close(jan)).status, 200);
  await p.rename(kara, "Kara Lund");
  const apr = await p.make("Apr", days("Kara Lund", ["2026-04-06"]), [hourly("Kara Lund", 20)]);
  assert.equal((await close(apr)).status, 200);
  const list = (await ok("GET", `${p.S}/pay/ytd?year=2026`)).rows;
  assert.deepEqual(list.map((r: any) => [r.name, r.net]), [["Kara Lund", DAILY_AND_EXTRAS + 100]], "one person, one row");
  const me = await p.portal(kara, "Kara Lund");
  const rows = (await ok("GET", `${p.S}/pay/ytd?year=2026&excludeId=${apr}`)).rows;
  const printed = ytdStatementMap(rows, (await get(apr)).doc.paidResult);
  assert.deepEqual({ "kara lund": printed["kara lund"] }, (await me.open(apr)).ytd);
  // January's own statement, printed again, still has the name it was paid under.
  const older = ytdStatementMap((await ok("GET", `${p.S}/pay/ytd?year=2026&excludeId=${jan}`)).rows, (await get(jan)).doc.paidResult);
  assert.equal(older["kara holm"].net, DAILY_AND_EXTRAS + 100);
  // "Compared with last time" knows it's the same person.
  assert.deepEqual((await ok("GET", `/api/timesheets/${apr}/pay/previous`)).employees.map((e: any) => e.name), ["Kara Lund"]);
});

test("closing or changing pay at the same moment as a rename, on a slow database: nothing is lost", async () => {
  const nap = (max: number) => new Promise((r) => setTimeout(r, Math.random() * max));
  let slow = false;
  const slowed = ["listTimesheets", "getTimesheet", "getSetting", "getSettings", "setSetting", "updateTimesheet", "insertTimesheet", "importAll"];
  for (const m of slowed) { const f = store[m].bind(store); store[m] = async (...a: any[]) => { if (!slow) return f(...a); await nap(4); const r = await f(...a); await nap(4); return r; }; }
  try {
    for (let n = 0; n < 24; n++) {
      const p = await place(`Race ${n}`);
      const who = await p.add("Kay Abel");
      await p.pay("Kay Abel");
      const id = await p.make("W", days("Kay Abel", ["2026-02-02", "2026-02-03", "2026-02-04"]), [hourly("Kay Abel", 20)]);
      const open = await get(id);
      const what = ["close", "close and save", "autosave", "advance"][n % 4];
      const other = {
        close: () => close(id),
        "close and save": () => call("PUT", `/api/timesheets/${id}`, { doc: { ...open.doc, status: "final" }, baseUpdatedAt: open.updatedAt }),
        autosave: () => call("PUT", `/api/timesheets/${id}`, { doc: { ...open.doc, notes: "typed" }, baseUpdatedAt: open.updatedAt }),
        advance: () => call("POST", `${p.S}/pay/advances`, { employee: "Kay Abel", amount: 77, date: "2026-01-05", mode: "per_period", perPeriod: 11 }),
      }[what]!;
      slow = true;
      const [r, o] = await Promise.all([nap(60).then(() => call("PUT", `${p.S}/employees/${who}`, { name: "Kim Abel" })), nap(60).then(other)]);
      slow = false;
      const note = `${what}: rename ${r.status}, other ${o.status}`;
      assert.equal(r.status, 200, note);
      const advances = await p.advances();
      assert.ok(advances.every((a) => a.employee === "Kim Abel"), note);
      assert.deepEqual((await ok("GET", `${p.S}/pay/settings`)).recurring.map((x: any) => x.employee), ["Kim Abel"], note);
      if (what.startsWith("close")) {
        assert.equal(o.status, 200, note);
        assert.equal((await locked(id))[0][1], 3 * 8 * 20 - 10 - 50, note);
        assert.equal(advances[0].repaid, 50, note);
        assert.deepEqual((await p.portal(who, "Kim Abel")).list.map((s) => s.label), ["W"], note);
      } else {
        assert.equal((await get(id)).doc.shifts[0].employee, "Kim Abel", note);
        if (what === "autosave") assert.equal((await get(id)).doc.notes, "typed", note);
        else assert.equal(advances.length, o.status === 200 ? 2 : 1, note);
      }
    }
  } finally { slow = false; for (const m of slowed) delete store[m]; }
});
