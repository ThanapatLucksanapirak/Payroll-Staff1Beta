// People without "See pay rates and money totals" (pay.view): no GET route may
// send them money under any field name, and hours, counts and minutes must stay.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-payhidden-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
process.env.SETUP_CODE = "PAYHIDDEN-CODE";
delete process.env.SUPABASE_URL;
delete process.env.APP_PASSWORD;

// Server files are only loaded with import() below: a normal import runs before DATA_DIR is set here.
import { addDays, startOfWeek, todayISO } from "../shared/dates";

let base = "";
let server: Server;
const jar: Record<string, string> = {};
let siteId = "", finalId = "", nextId = "";
const today = todayISO("UTC");
const from = addDays(today, -3), to = addDays(today, 3);

async function call(method: string, url: string, body?: unknown, as = "owner") {
  const headers: Record<string, string> = { "X-Requested-With": "payroll" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (jar[as]) headers.Cookie = jar[as];
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.equal(r.status, 200, `${a[0]} ${a[1]}: ${JSON.stringify(r.body)}`); return r.body; };

before(async () => {
  assert.equal((await import("../server/config")).DATA_DIR, path.resolve(dir), "the test must only ever use its temporary folder");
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
  const setup = await call("POST", "/api/auth/setup", { username: "boss", password: "correct horse", setupCode: "PAYHIDDEN-CODE" });
  jar.owner = (setup.headers.get("set-cookie") ?? "").split(";")[0];
  for (const [username, role] of [["mgr1", "manager"], ["view1", "viewer"]]) {
    await ok("POST", "/api/users", { username, password: "password-123", role });
    const r = await call("POST", "/api/auth/login", { username, password: "password-123" }, "none");
    jar[username] = (r.headers.get("set-cookie") ?? "").split(";")[0];
  }
  siteId = (await ok("GET", "/api/bootstrap")).sites[0].id;
  await ok("PUT", `/api/sites/${siteId}`, { timeSource: "kiosk", rules: { timezone: "UTC", weekStartsOn: 1, overtimeEnabled: true } });
  await ok("PUT", "/api/categories", [{ id: "chef", name: "Chef", siteId: null, payBasis: "hourly", fullDayRate: 0, halfDayRate: 0, hourlyRate: 31, isNetPay: true }]);

  // Every kind of money a timesheet can hold: standing items, a holiday, an advance, tips, a rate change.
  const ana = (hourlyRate: number, x = {}) => ({ name: "Ana Ruiz", categoryId: "custom", payBasis: "hourly", fullDayRate: 0, halfDayRate: 0, hourlyRate, isNetPay: true, excluded: false, adjustments: {}, bonuses: [], deductions: [], paymentMethod: "split", splitCashAmount: 75, ...x });
  await ok("PUT", `/api/sites/${siteId}/pay/rates`, { effectiveFrom: "", entries: [ana(21)] });
  await ok("PUT", `/api/sites/${siteId}/pay/rates`, { effectiveFrom: "2026-01-06", entries: [ana(23)] });
  await ok("PUT", `/api/sites/${siteId}/pay/settings`, {
    holidays: [{ id: "h1", date: "2026-01-05", name: "Flat", kind: "flat", flatBonus: 37 }, { id: "h2", date: "2026-01-06", name: "Double", kind: "multiplier", multiplier: 2 }],
    recurring: [{ id: "r1", employee: "Ana Ruiz", kind: "bonus", description: "Attendance", amount: 41 }, { id: "r2", employee: "Ana Ruiz", kind: "deduction", description: "Uniform", amount: 13 }],
  });
  await ok("POST", `/api/sites/${siteId}/pay/advances`, { employee: "Ana Ruiz", amount: 300, date: "2026-01-01", mode: "per_period", perPeriod: 47, note: "" });
  const sheet = (label: string, days: string[], status: string) => ({
    siteId, label, filename: `${label}.csv`, source: "csv", status, notes: "", periodStart: days[0], periodEnd: days.at(-1), rules: { overtimeEnabled: true, timezone: "UTC" },
    shifts: days.map((d, i) => ({ id: `s${i}`, employee: "Ana Ruiz", date: d, start: 540, end: 540 + 11 * 60, breakMinutes: 30, role: "", source: "csv", note: "" })),
    employees: [ana(23, { adjustments: { [days[0]]: { dockAmount: 7 } }, bonuses: [{ description: "Extra", amount: 17 }], deductions: [{ description: "Meal", amount: 11 }] })],
    manualEmployees: [{ id: "m1", name: "Zoe Manual", payMode: "lump_sum", lumpSum: 510, payDates: [], isNetPay: true, bonuses: [], deductions: [], excluded: false, categoryId: "custom" }],
    payExtras: { holidays: [], recurring: [], skippedRecurring: [], advances: [], tips: { mode: "per_day", total: 0, perDay: { [days[1]]: 59 }, split: "hours", points: {} } },
  });
  finalId = (await ok("POST", "/api/timesheets", { doc: sheet("Final", ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"], "final") })).id;
  nextId = (await ok("POST", "/api/timesheets", { doc: sheet("Next", ["2026-01-12", "2026-01-13"], "draft") })).id;

  // Labor, sales and forecast: hours worked yesterday, sales typed in, and a shift tomorrow.
  const yesterday = addDays(today, -1), tomorrow = addDays(today, 1);
  const employeeId = (await ok("POST", `/api/sites/${siteId}/employees`, { name: "Ana Ruiz", samePerson: true })).id;
  for (const [type, at] of [["in", "09:00"], ["out", "17:00"]]) await ok("POST", `/api/sites/${siteId}/punches`, { employeeId, type, at: `${yesterday}T${at}:00.000Z`, note: "seed" });
  await ok("PUT", `/api/sites/${siteId}/sales`, { date: yesterday, amount: 1234.5 });
  await ok("PUT", `/api/sites/${siteId}/schedule/week/${startOfWeek(tomorrow, 1)}`, { shifts: [{ employeeName: "Ana Ruiz", date: tomorrow, start: 600, end: 960 }] });
  await ok("PUT", "/api/permissions", { manager: { "pay.view": false }, viewer: { "pay.view": false } });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Every number in a payload, as "path" → value (list positions left out). */
function numbers(v: any, at = "", out: [string, number][] = []): [string, number][] {
  if (typeof v === "number") out.push([at, v]);
  else if (Array.isArray(v)) v.forEach((x) => numbers(x, `${at}[]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) numbers(x, at ? `${at}.${k}` : k, out);
  return out;
}

const routes = () => [
  "/api/bootstrap", "/api/timesheets", `/api/timesheets/${finalId}`, `/api/timesheets/${nextId}`, `/api/timesheets/${nextId}/pay/previous`,
  ...["wages", "pay/settings", "pay/context", "pay/advances", "pay/rates", "pay/ytd?year=2026", "employees", "timeclock", "timeclock/review", "timeclock/overtime",
    `timeclock/checklist?start=${from}&end=${to}`, "timeclock/auto-close", `punches?start=${from}&end=${to}`, `punches/shifts?start=${from}&end=${to}`, "schedule/week", "schedule/settings", "schedule/alerts", "time-off",
    "kiosk-notes", "fix-requests", `labor?from=${from}&to=${to}`, `sales?from=${from}&to=${to}`, `forecast?start=${from}&end=${to}`].map((p) => `/api/sites/${siteId}/${p}`),
  `/api/schedule?siteId=${siteId}&from=${from}&to=${to}`,
];

/** Numbers that aren't money. A new number a route sends must be hidden, or be added here on purpose. */
const NOT_PAY = new Set([
  "hours", "hoursWorked", "overtimeHours", "actualHours", "scheduledHoursRemaining", "weeklyHours", "dailyHours",
  "start", "end", "breakMinutes", "workedMinutes", "grossMinutes", "weekMinutes", "todayMinutes", "projectedWeekMinutes", "minutesLeft", "weeklyLimitMinutes", "dailyLimitMinutes",
  "employeeCount", "employees", "punches", "count", "days", "clean", "timesheets", "periods", "daysWithSales", "previousWeekShifts", "fullDays", "halfDays", "flaggedDays", "absentDays", "cancelledDays", "year",
  "multiplier", "denominations[]", // a holiday's 2x, and which bills the location uses
  // Location, schedule and app settings
  "clockInCutoff", "clockOutCutoff", "graceMinutes", "fullDayMinHours", "halfDayMinHours", "overtimeWeeklyHours", "overtimeDailyHours", "overtimeMultiplier", "weekStartsOn", "longShiftWarningHours",
  "minShiftMinutes", "roundingMinutes", "sessionDays", "retentionPerSite", "lateGraceMinutes", "noShowAfterMinutes", "minutes", "lookbackDays", "maxShiftHours", "cutoffMinutes",
]);
const leaf = (p: string) => p.split(".").pop()!;

test("without pay.view, no GET route sends a money figure under any name", async () => {
  const leaks: string[] = [];
  for (const as of ["mgr1", "view1"]) {
    for (const url of routes()) {
      const r = await call("GET", url, undefined, as);
      assert.equal(r.status, 200, `${as} ${url}`);
      for (const [p, v] of numbers(r.body)) if (v !== 0 && !NOT_PAY.has(leaf(p))) leaks.push(`${url.replace(/\?.*/, "").replace(siteId, ":id").replace(/timesheets\/[0-9a-f-]{36}/, "timesheets/:id")} ${p}`);
    }
  }
  assert.deepEqual([...new Set(leaks)], []);
});

test("without pay.view, hours, counts, minutes and settings are untouched", async () => {
  for (const url of routes()) {
    const plain = (body: any) => numbers(body).filter(([p]) => NOT_PAY.has(leaf(p)));
    const [own, hidden] = [plain((await call("GET", url)).body), plain((await call("GET", url, undefined, "view1")).body)];
    assert.deepEqual(hidden, own, url);
  }
  const f = await ok("GET", `/api/sites/${siteId}/forecast?start=${from}&end=${to}`, undefined, "view1");
  assert.deepEqual([f.actualHours, f.scheduledHoursRemaining, f.hasSchedule], [8, 6, true]);
});

test("hidden amounts are marked, but never as an entry in a list by date or person", async () => {
  const get = (p: string) => ok("GET", p, undefined, "view1");
  const { doc } = await get(`/api/timesheets/${nextId}`);
  assert.ok(doc.payHidden && doc.employees[0].payHidden && doc.payExtras.tips.payHidden);
  assert.ok(Object.values(doc.payExtras.tips.perDay).every((v) => v === 0));
  assert.ok(Object.values(doc.employees[0].adjustments).every((v: any) => v.dockAmount === 0));
  assert.deepEqual(Object.keys(await get(`/api/sites/${siteId}/sales?from=${from}&to=${to}`)), [addDays(today, -1)]);
  assert.deepEqual(Object.keys(await get(`/api/sites/${siteId}/pay/rates`)), ["ana ruiz"]);
  assert.deepEqual(Object.keys((await get(`/api/sites/${siteId}/pay/context`)).rates), ["ana ruiz"]);
  assert.equal(JSON.stringify(await ok("GET", `/api/timesheets/${nextId}`)).includes("payHidden"), false, "nothing is marked for people who see pay");
});

test("with pay.view the same routes still send the money", async () => {
  const f = await ok("GET", `/api/sites/${siteId}/forecast?start=${from}&end=${to}`);
  assert.deepEqual([f.paidSoFar, f.projected, f.remaining], [8 * 23, 14 * 23, 6 * 23]);
  const l = await ok("GET", `/api/sites/${siteId}/labor?from=${from}&to=${to}`);
  assert.deepEqual([l.totals.labor, l.totals.sales, l.totals.hours], [184, 1234.5, 8]);
  assert.ok(Math.abs(l.totals.pct * l.totals.sales - 184) < 1e-6, "the percentage and the sales give the labor cost, so all three are hidden");
  assert.deepEqual(Object.values(await ok("GET", `/api/sites/${siteId}/sales?from=${from}&to=${to}`)), [1234.5]);
  const t = (await ok("GET", `/api/timesheets/${finalId}`)).doc.paidResult.totals;
  for (const k of ["totalPay", "bonuses", "deductions", "docked", "tips", "holidayPremium", "advanceRepayments", "recurringBonuses", "recurringDeductions"]) assert.ok(t[k] > 0, k);
  const [a] = await ok("GET", `/api/sites/${siteId}/pay/advances`);
  assert.deepEqual([a.perPeriod, a.repaid, a.remaining], [47, 47, 253]);
});

test("general words are only hidden where they mean money", async () => {
  const { redactMoney } = await import("../server/permissions");
  const plain = { remaining: 3, scheduled: 5, projected: 480, projectedWeekMinutes: 2400, pct: 50, holiday: 1, advance: 2, hoursTotal: 8, daysWithSales: 4, repayments: [], bonuses: [] };
  assert.deepEqual(redactMoney(plain), plain);
  assert.deepEqual(redactMoney({ paidSoFar: 10, projected: 30, remaining: 20, actualHours: 8 }), { paidSoFar: 0, projected: 0, remaining: 0, actualHours: 8 });
  assert.deepEqual(redactMoney({ labor: 10, sales: null, pct: null, hours: 2 }), { labor: 0, sales: null, pct: null, hours: 2 });
});
