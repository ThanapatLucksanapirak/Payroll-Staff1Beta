// Amounts are sent as 0 to people without "See pay rates and money totals". Those
// zeros must never be saved over the real ones, even after access is given back.
// This runs the timesheet editor's real hooks against a real (temporary) server.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createElement } from "react";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-hiddensave-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
process.env.SETUP_CODE = "HIDDENSAVE-CODE";
delete process.env.SUPABASE_URL;
delete process.env.APP_PASSWORD;

// ── Just enough of a browser page for React to run a component that draws nothing ──
const stored = new Map<string, string>();
const target = () => ({ addEventListener() {}, removeEventListener() {} });
const doc: any = { ...target(), nodeType: 9, activeElement: null, documentElement: { ...target(), style: {} } };
const win: any = {
  ...target(), document: doc, location: { protocol: "http:" }, navigator: { userAgent: "test" }, HTMLIFrameElement: class {},
  setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); } },
};
doc.defaultView = win;
Object.assign(globalThis, { window: win, document: doc });

let base = "";
let server: Server;
let siteId = "";
const jar: Record<string, string> = {};
const realFetch = globalThis.fetch;
/** Requests the page made, and a switch to make its saves fail as if offline. */
const sent: { method: string; url: string; status: number }[] = [];
let offline = false;
let pageUser = "mgr";
globalThis.fetch = (async (url: any, init: any = {}) => {
  if (typeof url !== "string" || !url.startsWith("/")) return realFetch(url, init);
  if (offline && init.method !== "GET") throw new TypeError("offline");
  const res = await realFetch(base + url, { ...init, headers: { ...init.headers, Cookie: jar[pageUser] } });
  sent.push({ method: init.method, url, status: res.status });
  return res;
}) as typeof fetch;

async function call(method: string, url: string, body?: unknown, as = "owner") {
  const headers: Record<string, string> = { "X-Requested-With": "payroll", ...(jar[as] ? { Cookie: jar[as] } : {}) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await realFetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.equal(r.status, 200, `${a[0]} ${a[1]}: ${JSON.stringify(r.body)}`); return r.body; };
const access = (on: boolean) => ok("PUT", "/api/permissions", { manager: { "pay.view": on, ...(on ? { "timesheets.edit": true } : {}) } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => unknown, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (fn()) return;
  assert.fail(`waited too long: ${what}`);
}

const ana = (x = {}) => ({ name: "Ana Ruiz", categoryId: "custom", payBasis: "hourly", fullDayRate: 0, halfDayRate: 0, hourlyRate: 21.5, isNetPay: true, excluded: false, adjustments: {}, bonuses: [], deductions: [], ...x });
async function draft(label: string, x = {}) {
  return (await ok("POST", "/api/timesheets", {
    doc: {
      siteId, label, filename: `${label}.csv`, source: "csv", status: "draft", notes: "", periodStart: "2026-01-05", periodEnd: "2026-01-06", rules: {},
      shifts: [{ id: "s1", employee: "Ana Ruiz", date: "2026-01-05", start: 540, end: 1020, breakMinutes: 0, role: "", source: "csv", note: "" }],
      employees: [ana({ bonuses: [{ description: "Extra", amount: 17 }] })],
      manualEmployees: [{ id: "m", name: "Mo Manual", payMode: "lump_sum", lumpSum: 300 }],
      payExtras: { tips: { mode: "total", total: 61, perDay: {}, split: "hours", points: {} } }, ...x,
    },
  })).id as string;
}
/** The amounts saved on the server. */
const saved = async (id: string) => {
  const d = (await ok("GET", `/api/timesheets/${id}`)).doc;
  return { rate: d.employees[0].hourlyRate, bonus: d.employees[0].bonuses[0]?.amount, lump: d.manualEmployees[0].lumpSum, tips: d.payExtras?.tips?.total, label: d.label, status: d.status };
};
const REAL = { rate: 21.5, bonus: 17, lump: 300, tips: 61, status: "draft" };

// ── The timesheet editor: its hooks, with the options the workspace gives them ──
type Page = { ts: any; show: (seesPay: boolean) => void; close: () => Promise<void> };
const pages = new Set<Page>();
// A page left open by a failed test would go on retrying its saves.
afterEach(async () => { offline = false; for (const p of [...pages]) await p.close(); stored.clear(); });
let hooks: { useTimesheet: any; usePaySync: any; createRoot: any };
async function openPage(id: string, seesPay: boolean, autosave = true): Promise<Page> {
  const page: Page = { ts: null, show: () => {}, close: async () => {} };
  const Editor = ({ seesPay }: { seesPay: boolean }) => {
    const ts = hooks.useTimesheet(id, { autosave: autosave && seesPay, seesPay });
    hooks.usePaySync({ id, doc: ts.doc, edit: ts.edit, enabled: seesPay && !ts.payHidden, categories: [] });
    page.ts = ts;
    return null;
  };
  const container: any = { ...target(), nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "" };
  const root = hooks.createRoot(container);
  page.show = (v) => root.render(createElement(Editor, { seesPay: v }));
  page.close = async () => { pages.delete(page); root.unmount(); await wait(400); };
  pages.add(page);
  page.show(seesPay);
  await until("the timesheet to load", () => page.ts?.doc);
  return page;
}

before(async () => {
  assert.equal((await import("../server/config")).DATA_DIR, path.resolve(dir), "the test must only ever use its temporary folder");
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
  jar.owner = ((await call("POST", "/api/auth/setup", { username: "boss", password: "correct horse", setupCode: "HIDDENSAVE-CODE" })).headers.get("set-cookie") ?? "").split(";")[0];
  await ok("POST", "/api/users", { username: "mgr", password: "password-123", role: "manager" });
  jar.mgr = ((await call("POST", "/api/auth/login", { username: "mgr", password: "password-123" }, "none")).headers.get("set-cookie") ?? "").split(";")[0];
  siteId = (await ok("GET", "/api/bootstrap")).sites[0].id;
  await ok("PUT", `/api/sites/${siteId}/pay/settings`, { recurring: [{ id: "r1", employee: "Ana Ruiz", kind: "bonus", description: "Phone", amount: 15 }] });
  hooks = {
    useTimesheet: (await import("../client/src/hooks/useTimesheet")).useTimesheet,
    usePaySync: (await import("../client/src/hooks/usePaySync")).usePaySync,
    createRoot: (await import("react-dom/client")).createRoot,
  };
});

after(async () => {
  await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  (await import("../server/db")).closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("access comes back while a draft is open: the zeros are not saved and the real amounts load", async () => {
  const id = await draft("Autosave");
  await access(false);
  const page = await openPage(id, false);
  assert.equal(page.ts.doc.employees[0].hourlyRate, 0, "opened with hidden amounts");
  await access(true);
  page.show(true); // the page hears about it when it reconnects
  await wait(2500); // longer than autosave waits
  assert.deepEqual(await saved(id), { ...REAL, label: "Autosave" });
  assert.equal(page.ts.doc.employees[0].hourlyRate, 21.5, "the page has the real amounts");
  // From here it is an ordinary editor again.
  page.ts.edit((d: any) => ({ ...d, label: "Renamed" }));
  await until("the edit to save", () => page.ts.saveState === "saved" && !page.ts.dirty && page.ts.doc.label === "Renamed");
  assert.deepEqual(await saved(id), { ...REAL, label: "Renamed" });
  await page.close();
});

test("nothing the editor does can save a timesheet that was loaded with hidden amounts", async () => {
  const id = await draft("Every way");
  await access(false);
  const page = await openPage(id, false);
  await access(true); // the server allows saving again; the page hasn't heard yet
  const from = sent.length;
  page.ts.edit((d: any) => ({ ...d, label: "typed" }));
  page.ts.edit((d: any) => ({ ...d, status: "final" })); // Mark as final
  page.ts.undo(); page.ts.redo();
  assert.equal(await page.ts.save(), false, "Save");
  assert.equal(await page.ts.save(true), false, "Keep mine");
  await wait(100);
  assert.equal(page.ts.dirty, false);
  await page.close(); // saving on close
  assert.deepEqual(sent.slice(from).filter((r) => r.method !== "GET"), [], "no save was sent");
  assert.equal(stored.size, 0, "and no copy of the zeros was kept on the device");
  assert.deepEqual(await saved(id), { ...REAL, label: "Every way" });
});

test("an ordinary unsaved copy waits on the device while amounts are hidden, and comes back with them", async () => {
  const id = await draft("Kept");
  await access(true);
  let page = await openPage(id, true);
  await wait(1800); // let the standing items sync and save
  offline = true;
  page.ts.edit((d: any) => ({ ...d, label: "Kept offline" }));
  await wait(50);
  await page.close();
  offline = false;
  assert.equal(stored.size, 1, "kept on the device");
  await access(false);
  page = await openPage(id, false);
  assert.equal(page.ts.doc.label, "Kept");
  assert.equal(page.ts.doc.employees[0].hourlyRate, 0, "the copy's real amounts aren't shown while pay is hidden");
  assert.equal(stored.size, 1, "still kept");
  await access(true);
  page.show(true);
  await until("the kept edit to be saved", () => page.ts.doc.label === "Kept offline" && page.ts.saveState === "saved" && !page.ts.dirty);
  assert.deepEqual(await saved(id), { ...REAL, label: "Kept offline" });
  await page.close();
});

test("a copy of the zeros kept on the device is not offered back", async () => {
  const id = await draft("Old copy");
  await access(false);
  const hidden = (await ok("GET", `/api/timesheets/${id}`, undefined, "mgr")).doc;
  await access(true);
  const strip = (v: any): any => JSON.parse(JSON.stringify(v, (k, x) => (k === "payHidden" ? undefined : x)));
  // One kept by this version, and one kept by a page from before the update (nothing marks its zeros).
  for (const copy of [hidden, strip(hidden)]) {
    stored.set(`payroll.unsaved.${id}`, JSON.stringify({ at: Date.now(), base: null, doc: { ...copy, label: "zeros" } }));
    const page = await openPage(id, true);
    await wait(1800);
    assert.equal(page.ts.doc.label, "Old copy");
    assert.equal(stored.size, 0);
    await page.close();
    assert.deepEqual(await saved(id), { ...REAL, label: "Old copy" });
  }
});

test("pay details fetched while amounts are hidden don't change an open timesheet", async () => {
  const id = await draft("Sync", { payExtras: { recurring: [{ sourceId: "r1", employee: "Ana Ruiz", kind: "bonus", description: "Phone", amount: 15 }], holidays: [], advances: [], skippedRecurring: [], tips: null } });
  await access(true);
  const page = await openPage(id, true);
  await wait(200);
  await access(false); // taken away; this page still thinks it may edit
  page.ts.edit((d: any) => ({ ...d, shifts: [...d.shifts, { ...d.shifts[0], id: "s2", date: "2026-01-07" }] })); // a longer period looks the location's pay details up again
  await wait(700);
  assert.deepEqual(page.ts.doc.payExtras.recurring.map((r: any) => r.amount), [15]);
});

// ── The server's own check: also covers pages still running an older version ──
test("the server refuses to save anything it sent with hidden amounts", async () => {
  const id = await draft("Server");
  await ok("PUT", "/api/categories", [{ id: "chef", name: "Chef", siteId: null, payBasis: "hourly", hourlyRate: 31 }]);
  await ok("PUT", `/api/sites/${siteId}/pay/rates`, { effectiveFrom: "", entries: [ana()] });
  await access(false);
  const open = await ok("GET", `/api/timesheets/${id}`, undefined, "mgr");
  const wages = await ok("GET", `/api/sites/${siteId}/wages`, undefined, "mgr");
  const pay = await ok("GET", `/api/sites/${siteId}/pay/settings`, undefined, "mgr");
  const cats = (await ok("GET", "/api/bootstrap", undefined, "mgr")).categories;
  assert.equal((await call("PUT", `/api/timesheets/${id}`, { doc: open.doc }, "mgr")).status, 403, "without access: not allowed at all, as before");
  await access(true);
  await ok("PATCH", `/api/users/${(await ok("GET", "/api/users")).find((u: any) => u.username === "mgr").id}`, { role: "admin" }); // the most they could be given
  const tries: [string, string, unknown][] = [
    ["PUT", `/api/timesheets/${id}`, { doc: open.doc, baseUpdatedAt: open.updatedAt }],
    ["PUT", `/api/timesheets/${id}`, { doc: { ...open.doc, label: "typed", status: "final" }, force: true }],
    ["POST", "/api/timesheets", { doc: { ...open.doc, label: "a copy" } }],
    ["PUT", `/api/sites/${siteId}/pay/rates`, { effectiveFrom: "", entries: open.doc.employees }],
    ["PUT", `/api/sites/${siteId}/pay/rates`, { effectiveFrom: "", entries: wages }],
    ["PUT", `/api/sites/${siteId}/pay/settings`, { recurring: pay.recurring }],
    ["PUT", "/api/categories", cats.map((c: any) => ({ ...c, name: "Cook" }))],
  ];
  for (const [method, url, body] of tries) {
    const r = await call(method, url, body, "mgr");
    assert.equal(r.status, 409, `${method} ${url}: ${r.status}`);
    assert.equal(r.body.payHidden, true);
    assert.match(r.body.error, /hidden/);
  }
  assert.deepEqual(await saved(id), { ...REAL, label: "Server" });
  assert.equal((await ok("GET", `/api/sites/${siteId}/wages`))[0].hourlyRate, 21.5);
  assert.equal((await ok("GET", `/api/sites/${siteId}/pay/settings`)).recurring[0].amount, 15);
  assert.equal((await ok("GET", "/api/bootstrap")).categories[0].hourlyRate, 31);
  // The same requests with real figures still work.
  const real = await ok("GET", `/api/timesheets/${id}`, undefined, "mgr");
  assert.equal(JSON.stringify(real).includes("payHidden"), false);
  await ok("PUT", `/api/timesheets/${id}`, { doc: real.doc, baseUpdatedAt: real.updatedAt }, "mgr");
});

test("a page from before the update can't save zeros it loaded back then", async () => {
  const id = await draft("Old page");
  const real = await ok("GET", `/api/timesheets/${id}`);
  // What the old server sent (no marks), after the old page added the standing items back.
  const zeros = { ...real.doc, employees: [{ ...real.doc.employees[0], hourlyRate: 0, bonuses: [{ description: "Extra", amount: 0 }] }], manualEmployees: [{ ...real.doc.manualEmployees[0], lumpSum: 0 }],
    payExtras: { ...real.doc.payExtras, tips: { ...real.doc.payExtras.tips, total: 0 }, recurring: [{ sourceId: "r1", employee: "Ana Ruiz", kind: "bonus", description: "Phone", amount: 15 }] } };
  const r = await call("PUT", `/api/timesheets/${id}`, { doc: zeros, baseUpdatedAt: real.updatedAt }, "mgr");
  assert.equal(r.status, 409);
  assert.deepEqual(await saved(id), { ...REAL, label: "Old page" });
  // Changing or clearing only some of the amounts is ordinary editing, on any page.
  await ok("PUT", `/api/timesheets/${id}`, { doc: { ...real.doc, manualEmployees: [{ ...real.doc.manualEmployees[0], lumpSum: 0 }] } }, "mgr");
  assert.deepEqual(await saved(id), { ...REAL, lump: 0, label: "Old page" });
  // This version's page says it had the real amounts, so clearing every one of them is allowed.
  await ok("PUT", `/api/timesheets/${id}`, { doc: zeros, sawPay: true }, "mgr");
  assert.equal((await saved(id)).rate, 0);
});

test("closing payroll with a former name on it: the page goes back to the draft, with the changes kept", async () => {
  await access(true);
  const bea = await ok("POST", `/api/sites/${siteId}/employees`, { name: "Bea Frost" });
  await ok("PUT", `/api/sites/${siteId}/employees/${bea.id}`, { name: "Bea Stone" });
  const id = await draft("Later", {
    shifts: [{ id: "s1", employee: "Bea Frost", date: "2026-01-05", start: 540, end: 1020, breakMinutes: 0, role: "", source: "csv", note: "" }],
    employees: [ana({ name: "Bea Frost" })],
  });
  const page = await openPage(id, true);
  page.ts.edit((d: any) => ({ ...d, label: "Typed just before", status: "final" }));
  await until("the edit to show", () => page.ts.doc.status === "final");
  await until("the refusal", () => page.ts.doc.status === "draft" && page.ts.saveState === "saved");
  assert.equal(page.ts.doc.label, "Typed just before");
  assert.deepEqual([(await saved(id)).status, (await saved(id)).label], ["draft", "Typed just before"]);
  // Still an ordinary editor: fix the name and close it.
  const fix = (n: string) => (n === "Bea Frost" ? "Bea Stone" : n);
  page.ts.edit((d: any) => ({ ...d, shifts: d.shifts.map((s: any) => ({ ...s, employee: fix(s.employee) })), employees: d.employees.map((e: any) => ({ ...e, name: fix(e.name) })), status: "final" }));
  await until("the edit to show", () => page.ts.dirty);
  await until("it to be final", () => page.ts.doc.status === "final" && page.ts.saveState === "saved" && !page.ts.dirty);
  assert.equal((await saved(id)).status, "final");
  await page.close();
});
