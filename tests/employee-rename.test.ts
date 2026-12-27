// Renaming someone on the staff list: their saved rate, rate history, advances and
// standing items follow them in one step, drafts open with the new name, finalized
// timesheets never change, and they still see their own earlier statements.
// (More about timesheets that still have the old name: rename-sheets.test.ts.)
// Runs a real server on a temporary SQLite database. Everyone here is invented.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-rename-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.KIOSK_HOST;

let base = "";
let server: Server;
let admin = "";
let siteId = "";
let store: any;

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

const rate = (name: string, fullDayRate: number) => ({
  name, categoryId: "custom", payBasis: "day_rate", fullDayRate, halfDayRate: fullDayRate / 2, hourlyRate: 0, isNetPay: true, excluded: false, adjustments: {}, bonuses: [], deductions: [],
});
/** A timesheet paying `names` a full day on each date. */
const sheet = (label: string, names: string[], dates: string[], extra: Record<string, unknown> = {}) => ({
  siteId, label, filename: `${label}.csv`, source: "csv", status: "draft", notes: "", periodStart: dates[0], periodEnd: dates.at(-1),
  shifts: names.flatMap((n, i) => dates.map((d, j) => ({ id: `s${i}-${j}`, employee: n, date: d, start: 600, end: 1260, breakMinutes: 0, role: "", source: "csv", note: "" }))),
  employees: names.map((n) => rate(n, 100)), manualEmployees: [], rules: {}, ...extra,
});
async function make(label: string, names: string[], dates: string[], final = false, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call("POST", "/api/timesheets", { doc: sheet(label, names, dates, extra) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  if (final) assert.equal((await call("PATCH", `/api/timesheets/${r.body.id}`, { status: "final" })).status, 200);
  return r.body.id;
}
const add = async (name: string, more: Record<string, unknown> = {}) => {
  const r = await call("POST", `${S()}/employees`, { name, ...more });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};
const rename = (id: string, name: string, more: Record<string, unknown> = {}) => call("PUT", `${S()}/employees/${id}`, { name, ...more });
/** The stored row, exactly as the database holds it. */
const raw = (id: string) => store.db.prepare("select * from recent_uploads where id = ?").get(id);
const rawSettings = () => store.db.prepare("select key, value from app_settings where key like ? order by key").all(`%:${siteId}`);
const person = async (id: string) => JSON.parse(await store.getSetting(`employees:${siteId}`)).employees.find((e: any) => e.id === id);
const docOf = async (id: string) => (await call("GET", `/api/timesheets/${id}`)).body;
const advances = async () => (await call("GET", `${S()}/pay/advances`)).body as any[];
const standing = async () => (await call("GET", `${S()}/pay/settings`)).body.recurring as any[];
const wages = async () => (await call("GET", `${S()}/wages`)).body as any[];
const history = async () => (await call("GET", `${S()}/pay/rates`)).body as Record<string, any>;

/** Saved rate with a change in it, an advance, a standing deduction, for one person. */
async function givePay(name: string, dayRate = 120) {
  assert.equal((await call("PUT", `${S()}/pay/rates`, { effectiveFrom: "", entries: [rate(name, 100)] })).status, 200);
  if (dayRate !== 100) assert.equal((await call("PUT", `${S()}/pay/rates`, { effectiveFrom: "2026-03-01", entries: [rate(name, dayRate)] })).status, 200);
  assert.equal((await call("POST", `${S()}/pay/advances`, { employee: name, amount: 90, date: "2026-01-02", mode: "periods", periods: 3 })).status, 200);
  const recurring = [...(await standing()), { id: `r-${name}`, employee: name, kind: "deduction", description: "Uniform", amount: 10 }];
  assert.equal((await call("PUT", `${S()}/pay/settings`, { recurring })).status, 200);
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
  siteId = (await call("GET", "/api/bootstrap")).body.sites[0].id;
  assert.equal((await call("PUT", S(), { timeSource: "kiosk" })).status, 200);
  assert.equal((await call("PUT", `${S()}/portal`, { enabled: true })).status, 200);
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a rename moves the saved rate, rate history, advance, standing item and drafts; finalized sheets don't change", async () => {
  const id = await add("Nora Vale", { pin: "4821" });
  await givePay("Nora Vale");
  await call("PUT", `${S()}/pay/rates`, { effectiveFrom: "", entries: [rate("Otto Finch", 80)] });
  const paid = await make("Jan", ["Nora Vale", "Otto Finch"], ["2026-01-05", "2026-01-06"], true);
  const draft = await make("Feb", ["Nora Vale", "Otto Finch"], ["2026-02-02", "2026-02-03"]);
  // The workspace saves the pay extras into the draft; do the same here.
  const d0 = await docOf(draft);
  const extras = { holidays: [], recurring: [{ sourceId: "r-Nora Vale", employee: "Nora Vale", kind: "deduction", description: "Uniform", amount: 10 }], skippedRecurring: [], advances: [{ advanceId: (await advances())[0].id, employee: "Nora Vale", description: "Advance repayment", scheduled: 30, remaining: 60 }], tips: null };
  assert.equal((await call("PUT", `/api/timesheets/${draft}`, { doc: { ...d0.doc, payExtras: extras }, baseUpdatedAt: d0.updatedAt })).status, 200);
  const openTab = await docOf(draft); // someone has the draft open during the rename
  const site2 = (await call("POST", "/api/sites", { name: "Uptown" })).body.id;
  assert.equal((await call("PUT", `/api/sites/${site2}/pay/rates`, { effectiveFrom: "", entries: [rate("Nora Vale", 70)] })).status, 200);
  const draft2 = await make("Uptown", ["Nora Vale"], ["2026-02-02"], false, { siteId: site2 });
  const paidBefore = raw(paid), draftBefore = raw(draft);
  const totalBefore = raw(draft).total_pay;
  assert.equal(totalBefore, 200 - 10 - 30 + 200);

  assert.equal((await rename(id, "Nora Hale")).status, 200);

  const w = await wages();
  assert.deepEqual(w.map((x) => [x.name, x.fullDayRate]).sort(), [["Nora Hale", 120], ["Otto Finch", 80]], "the saved rate follows");
  const h = await history();
  assert.equal(h["nora vale"], undefined);
  assert.equal(h["nora hale"].name, "Nora Hale");
  assert.deepEqual(h["nora hale"].history.map((x: any) => [x.until, x.fullDayRate]), [["2026-03-01", 100]], "the rate history follows");
  const a = await advances();
  assert.deepEqual(a.map((x) => [x.employee, x.repaid, x.remaining]), [["Nora Hale", 30, 60]], "the advance follows, with its repayments");
  assert.deepEqual((await standing()).map((x) => [x.employee, x.amount]), [["Nora Hale", 10]], "the standing deduction follows");

  assert.deepEqual(raw(paid), paidBefore, "the finalized timesheet is byte for byte the same");

  const d1 = (await docOf(draft)).doc;
  assert.deepEqual([...new Set(d1.shifts.map((s: any) => s.employee))].sort(), ["Nora Hale", "Otto Finch"]);
  assert.deepEqual(d1.employees.map((e: any) => e.name).sort(), ["Nora Hale", "Otto Finch"]);
  assert.deepEqual([d1.payExtras.recurring[0].employee, d1.payExtras.advances[0].employee], ["Nora Hale", "Nora Hale"]);
  assert.deepEqual(raw(draft), draftBefore, "opened with the new name, but not written by the rename");

  assert.deepEqual((await person(id)).formerNames, ["Nora Vale"]);
  const typed = await call("PUT", `/api/timesheets/${draft}`, { doc: { ...openTab.doc, notes: "typed" }, baseUpdatedAt: openTab.updatedAt });
  assert.equal(typed.status, 200, "a tab that was open keeps saving");
  const reopened = (await docOf(draft)).doc;
  assert.deepEqual([reopened.notes, reopened.shifts[0].employee], ["typed", "Nora Hale"], "and it's still hers, with the new name");
  assert.deepEqual((await call("GET", `/api/sites/${site2}/wages`)).body.map((x: any) => [x.name, x.fullDayRate]), [["Nora Vale", 70]], "another location is left alone");
  assert.deepEqual((await docOf(draft2)).doc.shifts.map((s: any) => s.employee), ["Nora Vale"]);

  // Finalizing the draft takes the standing deduction and the advance exactly once, under the new name.
  assert.equal((await call("PATCH", `/api/timesheets/${draft}`, { status: "final" })).body.totalPay, totalBefore);
  assert.deepEqual((await advances()).map((x) => [x.employee, x.repaid, x.remaining]), [["Nora Hale", 60, 30]]);
});

test("after a rename they still see their own earlier statements, and one year to date", async () => {
  const signIn = await call("POST", "/api/portal/login", { siteId, name: "Nora Hale", pin: "4821" }, "");
  assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
  const me = cookieOf(signIn);
  const list = await call("GET", "/api/portal/statements", undefined, me);
  assert.deepEqual(list.body.map((s: any) => s.label), ["Feb", "Jan"]);
  const [feb, jan] = list.body;
  const s1 = (await call("GET", `/api/portal/statements/${jan.id}`, undefined, me)).body;
  assert.deepEqual(s1.result.employees.map((e: any) => e.name), ["Nora Vale"], "the earlier statement as it was paid, and only theirs");
  assert.deepEqual(s1.ytd, { "nora vale": { gross: 200, net: 160 } });
  const s2 = (await call("GET", `/api/portal/statements/${feb.id}`, undefined, me)).body;
  assert.deepEqual(s2.result.employees.map((e: any) => e.name), ["Nora Hale"]);
  assert.deepEqual(s2.ytd, { "nora hale": { gross: 400, net: 320 } }, "the year to date covers both names");
});

test("going back to their own former name needs no question", async () => {
  const id = (await call("GET", `${S()}/employees`)).body.find((e: any) => e.name === "Nora Hale").id;
  assert.equal((await rename(id, "Nora Vale")).status, 200);
  assert.deepEqual((await person(id)).formerNames, ["Nora Hale"]);
  assert.ok((await wages()).some((w) => w.name === "Nora Vale" && w.fullDayRate === 120));
  assert.deepEqual((await advances()).map((x) => x.employee), ["Nora Vale"]);
  // Other edits (the form always sends the name too) change no pay records.
  const before = JSON.stringify(rawSettings().filter((r: any) => !r.key.startsWith("employees:")));
  assert.equal((await rename(id, "Nora Vale", { role: "Cook" })).status, 200);
  assert.equal((await rename(id, "NORA Vale")).status, 200);
  assert.deepEqual((await person(id)).formerNames, ["Nora Hale"], "a change of capitals isn't a new name");
  assert.equal(JSON.stringify(rawSettings().filter((r: any) => !r.key.startsWith("employees:"))), before);
});

test("a name that already has someone else's pay records is refused, and nothing changes", async () => {
  const id = await add("Pia Stone");
  await givePay("Pia Stone");
  const before = JSON.stringify(rawSettings());
  const r = await rename(id, "otto  finch"); // on no staff list, but has a saved rate and finalized pay
  assert.equal(r.status, 409);
  assert.match(r.body.error, /otto finch already has pay history here \(saved rates\)/i);
  assert.equal(JSON.stringify(rawSettings()), before);
});

test("a draft with both names is refused rather than guessed at", async () => {
  const id = await add("Rae Lind");
  const both = await make("Both", ["Rae Lind", "Rae Lindt"], ["2026-05-04"]);
  const before = raw(both);
  // "Rae Lindt" is only a name in this draft: her own, from an import under the other spelling.
  const r = await rename(id, "Rae Lindt");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.deepEqual(raw(both), before);
  assert.equal((await person(id)).name, "Rae Lind");
  await call("DELETE", `/api/timesheets/${both}`);
});

test("a failure part-way leaves every record under the old name", async () => {
  const id = await add("Tess Moor");
  await givePay("Tess Moor");
  const draft = await make("Fail", ["Tess Moor"], ["2026-06-01"]);
  const settingsBefore = JSON.stringify(rawSettings());
  const draftBefore = raw(draft);
  // Let some writes through, then fail, at every step the rename has.
  for (let allow = 0; allow < 5; allow++) { // the staff list and four pay records
    const setOne = store.setSettingSync;
    let n = 0;
    const gate = (orig: any) => function (this: any, ...args: any[]) { if (n++ >= allow) throw new Error("disk full"); return orig.apply(this, args); };
    store.setSettingSync = gate(setOne);
    const r = await rename(id, "Tess Moore").finally(() => { delete store.setSettingSync; });
    assert.equal(r.status, 500, `allowed ${allow} writes`);
    assert.equal(JSON.stringify(rawSettings()), settingsBefore, `allowed ${allow} writes: settings unchanged`);
    assert.deepEqual(raw(draft), draftBefore, `allowed ${allow} writes: draft unchanged`);
    assert.ok((await call("GET", `${S()}/employees`)).body.some((e: any) => e.name === "Tess Moor"));
  }
  assert.equal((await rename(id, "Tess Moore")).status, 200, "and it goes through once the database is well again");
  assert.deepEqual((await docOf(draft)).doc.shifts.map((s: any) => s.employee), ["Tess Moore"]);
});

test("over a network: a refused save changes nothing, and a lost answer is checked before it's called a failure", async () => {
  const id = await add("Uma Reed");
  await givePay("Uma Reed");
  const settingsBefore = JSON.stringify(rawSettings());
  const importAll = store.importAll.bind(store);
  const calls: any[] = [];
  store.kind = "supabase";
  try {
    store.importAll = async (data: any) => { calls.push(data); throw new Error("network gone"); };
    assert.equal((await rename(id, "Uma Reid")).status, 500);
    assert.equal(JSON.stringify(rawSettings()), settingsBefore);
    assert.deepEqual([calls.length, calls[0].timesheets.length, calls[0].settings.length], [1, 0, 5], "everything in one request");
    assert.ok((await call("GET", `${S()}/employees`)).body.some((e: any) => e.name === "Uma Reed"));
    store.importAll = async (data: any, opts: any) => { await importAll(data, opts); throw new Error("answer lost"); };
    assert.equal((await rename(id, "Uma Reid")).status, 200);
  } finally { store.kind = "sqlite"; delete store.importAll; }
  assert.equal((await person(id)).name, "Uma Reid");
  assert.ok((await wages()).some((w) => w.name === "Uma Reid"));
});
