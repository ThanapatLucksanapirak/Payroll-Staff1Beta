// Labor vs. sales uses what was paid on finalized timesheets. Labor is each day's base
// pay (after docks) for people with shifts: tips, holiday premiums, standing items,
// advances and manual employees are not part of it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { addDays, todayISO } from "../shared/dates";

const TZ = "America/New_York";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-labor-final-"));
let base = "";
let server: Server;
let owner = "";
let siteId = "";
const today = todayISO(TZ);
const closedDay = addDays(today, -2);
const draftDay = addDays(today, -1);

async function call(method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = { Cookie: owner, "X-Requested-With": "payroll" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const cook = (hourlyRate: number) => call("PUT", "/api/categories", [{ id: "cook", name: "Cook", siteId: null, payBasis: "hourly", hourlyRate }]);
/** Ana Test, 9:00 to 17:00 (8 hours) on `date`, paid by the Cook category. */
const sheet = (date: string, extra: Record<string, unknown> = {}) => ({
  siteId, label: date, status: "draft", rules: { timezone: TZ }, periodStart: date, periodEnd: date,
  shifts: [{ id: `s-${date}`, employee: "Ana Test", date, start: 540, end: 1020 }],
  employees: [{ name: "Ana Test", categoryId: "cook" }], manualEmployees: [], ...extra,
});
async function labor(date: string) {
  const r = await call("GET", `/api/sites/${siteId}/labor?from=${closedDay}&to=${today}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.days.find((d: any) => d.date === date);
}

before(async () => {
  process.env.DATA_DIR = dir;
  process.env.BACKUPS = "off";
  process.env.SETUP_CODE = "LABORTEST-CODE";
  delete process.env.SUPABASE_URL;
  delete process.env.APP_PASSWORD;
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
  const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "payroll" }, body: JSON.stringify({ username: "boss", password: "correct horse", setupCode: "LABORTEST-CODE" }) });
  owner = (setup.headers.get("set-cookie") ?? "").split(";")[0];
  siteId = (await call("GET", "/api/bootstrap")).body.sites[0].id;
  // Hours from Square with no Square connection: labor and the forecast can only use saved timesheets.
  assert.equal((await call("PUT", `/api/sites/${siteId}`, { timeSource: "square", rules: { timezone: TZ } })).status, 200);
  assert.equal((await cook(10)).status, 200);
  assert.equal((await call("PUT", `/api/sites/${siteId}/wages`, [{ name: "Ana Test", categoryId: "cook" }])).status, 200);
  assert.equal((await call("PUT", `/api/sites/${siteId}/pay/settings`, {
    holidays: [{ id: "h", date: closedDay, name: "Holiday", kind: "flat", flatBonus: 25 }],
    recurring: [{ id: "r", employee: "Ana Test", kind: "bonus", description: "Attendance", amount: 15 }],
  })).status, 200);

  const closed = await call("POST", "/api/timesheets", { doc: sheet(closedDay, {
    employees: [{ name: "Ana Test", categoryId: "cook", adjustments: { [closedDay]: { dockAmount: 5 } } }],
    manualEmployees: [{ id: "m1", name: "Cy Test", payMode: "by_date", payDates: [{ date: closedDay, amount: 500 }] }],
    payExtras: { holidays: [], recurring: [], skippedRecurring: [], advances: [], tips: { mode: "total", total: 40, perDay: {}, split: "hours", points: {} } },
  }) });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const fin = await call("PATCH", `/api/timesheets/${closed.body.id}`, { status: "final" });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  // 80 base - 5 dock + 25 holiday + 15 standing + 40 tips, and 500 for the manual employee
  assert.equal(fin.body.totalPay, 655);
  assert.equal((await call("POST", "/api/timesheets", { doc: sheet(draftDay) })).status, 200);
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("labor is base pay after docks, without tips, premiums, standing items or manual employees", async () => {
  const d = await labor(closedDay);
  assert.equal(d.laborSource, "timesheet");
  assert.equal(d.labor, 75);
  assert.equal(d.hours, 8);
});

test("a finalized day keeps the labor that was paid after a rate change; a draft day follows the new rate", async () => {
  assert.equal((await cook(12)).status, 200);
  assert.equal((await labor(closedDay)).labor, 75);
  assert.equal((await labor(draftDay)).labor, 96);
});

test("the forecast counts each saved shift once, at today's saved rates", async () => {
  assert.equal((await cook(12)).status, 200);
  const f = await call("GET", `/api/sites/${siteId}/forecast?start=${closedDay}&end=${today}`);
  assert.equal(f.status, 200, JSON.stringify(f.body));
  assert.equal(f.body.basis, "timesheets");
  assert.equal(f.body.actualHours, 16);
  assert.equal(f.body.paidSoFar, 192); // 16 h x 12
  assert.equal(f.body.projected, 192);
});
