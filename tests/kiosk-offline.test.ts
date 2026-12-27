// A punch the tablet saved while offline and the server can't accept (too old,
// wrong PIN, out of order, clock ahead...) must never just disappear: it waits
// on Live as a fix request until a manager approves or declines it. A real
// server on a temporary SQLite database, and the tablet's own queue code.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type FixRequest, MAX_UNVERIFIED_WAITING } from "../shared/kiosk";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-kiosk-offline-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
process.env.PHOTO_CLEANUP = "off";
process.env.KIOSK_LOCK_MS = "400";
delete process.env.SETUP_CODE;
delete process.env.SUPABASE_URL;
delete process.env.KIOSK_HOST;

const MIN = 60_000;
const H = 60 * MIN;
let base = "";
let server: Server;
let admin = "";
let siteId = "";
let token = "";
let ana = "";
let ben = "";
let people = 0;

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const hs: Record<string, string> = { ...headers };
  if (body !== undefined) hs["Content-Type"] = "application/json";
  const res = await fetch(base + url, { method, headers: hs, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}
const A = (method: string, url: string, body?: unknown) => call(method, url, body, { Cookie: admin, "X-Requested-With": "payroll" });
const K = (method: string, url: string, body?: unknown, t = token) => call(method, url, body, { "X-Kiosk-Token": t });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** What a tablet sends for a punch from its offline queue. */
const queued = (over: Record<string, unknown> = {}) => ({ id: randomUUID() as string, type: "in", pin: "1234", employeeId: ana, at: ago(10 * MIN), ...over });
const requests = async (): Promise<FixRequest[]> => (await A("GET", `/api/sites/${siteId}/fix-requests`)).body;
const requestFor = async (id: string) => (await requests()).filter((r) => r.queuedId === id);
const zone = async () => (await A("GET", "/api/bootstrap")).body.sites.find((s: any) => s.id === siteId).rules.timezone as string;
/** The checklist's lines for the local dates from `from` to `to`. */
const checklist = async (from: string, to: string) => {
  const { instantToLocal } = await import("../shared/dates");
  const tz = await zone();
  const r = await A("GET", `/api/sites/${siteId}/timeclock/checklist?start=${instantToLocal(from, tz).date}&end=${instantToLocal(to, tz).date}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items as any[];
};
const savedPunch = async (id: string) => (await (await import("../server/db")).db()).getPunch(id);
/** A new device: its own PIN lock, photos off. */
async function device(name = "Door", photo = false): Promise<string> {
  const d = await A("POST", `/api/sites/${siteId}/kiosk-devices`, { name });
  await A("PUT", `/api/sites/${siteId}/kiosk-devices/${d.body.device.id}/options`, { photo });
  return d.body.token;
}
/** Someone new, so one test's punches don't affect another's. */
async function person(pin = String(3100 + ++people * 7)): Promise<{ id: string; pin: string; name: string }> {
  const name = `Person ${String.fromCharCode(64 + people)}`;
  const r = await A("POST", `/api/sites/${siteId}/employees`, { name, pin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { id: r.body.id, pin, name };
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
  const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "payroll" }, body: JSON.stringify({ username: "owner", password: "correct horse", setupCode: code }) });
  admin = (setup.headers.get("set-cookie") ?? "").split(";")[0];
  siteId = (await A("GET", "/api/bootstrap")).body.sites[0].id;
  await A("PUT", `/api/sites/${siteId}`, { timeSource: "kiosk", kioskLoginMode: "name_pin" });
  ana = (await A("POST", `/api/sites/${siteId}/employees`, { name: "Ana Ruiz", pin: "1234" })).body.id;
  ben = (await A("POST", `/api/sites/${siteId}/employees`, { name: "Ben Lee", pin: "5678" })).body.id;
});
beforeEach(async () => { token = await device(); });

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
  const { closeDatabase } = await import("../server/db");
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── Server: a refused queued punch waits for a manager ───────────────────────
test("a queued punch over 24 hours old waits for a manager instead of being refused", async () => {
  const p = queued({ at: ago(30 * H) });
  const r = await K("POST", "/api/kiosk/punch", p);
  assert.equal(r.status, 200, `older tablet pages delete a refused punch: ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, { held: true });
  const [f, ...more] = await requestFor(p.id);
  assert.equal(more.length, 0);
  assert.equal(f.status, "pending");
  assert.equal(f.employeeId, ana);
  assert.equal(f.employeeName, "Ana Ruiz");
  assert.equal(f.type, "in");
  assert.equal(f.at, p.at, "the time of the tap is kept");
  assert.match(f.refused!, /24 hours/);
  assert.ok(!f.unverified, "the PIN was right");
  assert.equal(await savedPunch(p.id), null, "not worked time until a manager approves it");
});

test("each reason a queued punch can't be saved is kept with a plain reason", async () => {
  const who = await person();
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["clock ahead", { at: new Date(Date.now() + 3 * H).toISOString() }, /clock was ahead/],
    ["out of order", { type: "out" }, /not clocked in/],
    ["unreadable time", { at: "not a time" }, /can't be read/],
  ];
  for (const [name, over, reason] of cases) {
    const p = queued({ employeeId: who.id, pin: who.pin, ...over });
    const r = await K("POST", "/api/kiosk/punch", p);
    assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body, { held: true }, name);
    const [f] = await requestFor(p.id);
    assert.ok(f, name);
    assert.match(f.refused!, reason, name);
    assert.equal(f.employeeName, who.name, name);
    assert.ok(Number.isFinite(Date.parse(f.at)), name);
    assert.equal(await savedPunch(p.id), null, name);
  }
});

test("a queued punch isn't lost when the time clock was turned off, or the person was removed or made inactive", async () => {
  const gone = await person();
  const idle = await person();
  const off = queued();
  await A("PUT", `/api/sites/${siteId}`, { timeSource: "square" });
  try {
    assert.deepEqual((await K("POST", "/api/kiosk/punch", off)).body, { held: true });
    assert.equal((await K("POST", "/api/kiosk/punch", { id: randomUUID(), type: "in", pin: "1234", employeeId: ana })).status, 403, "live: refused as before");
  } finally {
    await A("PUT", `/api/sites/${siteId}`, { timeSource: "kiosk" });
  }
  assert.match((await requestFor(off.id))[0].refused!, /turned off/);

  assert.equal((await K("POST", "/api/kiosk/punch", queued({ employeeId: gone.id, pin: gone.pin, at: ago(2 * H) }))).status, 200);
  assert.equal((await K("POST", "/api/kiosk/punch", queued({ employeeId: gone.id, pin: gone.pin, type: "out", at: ago(90 * MIN) }))).status, 200);
  assert.equal((await A("DELETE", `/api/sites/${siteId}/employees/${gone.id}`)).status, 200);
  assert.equal((await A("PUT", `/api/sites/${siteId}/employees/${idle.id}`, { active: false })).status, 200);
  const p1 = queued({ employeeId: gone.id, pin: gone.pin });
  const p2 = queued({ employeeId: idle.id, pin: idle.pin });
  for (const p of [p1, p2]) assert.deepEqual((await K("POST", "/api/kiosk/punch", p)).body, { held: true });
  const [f1] = await requestFor(p1.id);
  assert.equal(f1.employeeName, gone.name, "named from their last punch");
  assert.equal(f1.unverified, true);
  assert.match(f1.refused!, /isn't in the employee list/);
  const [f2] = await requestFor(p2.id);
  assert.equal(f2.employeeName, idle.name);
  assert.equal(f2.unverified, true);
  assert.match(f2.refused!, /isn't active/);
});

test("sending the same punch again never makes a second request, even after it was decided or the tablet was set up again", async () => {
  const p = queued({ at: ago(30 * H) });
  await K("POST", "/api/kiosk/punch", p);
  assert.deepEqual((await K("POST", "/api/kiosk/punch", p)).body, { held: true });
  const both = await Promise.all([K("POST", "/api/kiosk/punch", p), K("POST", "/api/kiosk/punch", p)]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal((await requestFor(p.id)).length, 1);
  assert.deepEqual((await K("POST", "/api/kiosk/punch", p, await device("Set up again"))).body, { held: true });
  assert.equal((await requestFor(p.id)).length, 1);
  const [f] = await requestFor(p.id);
  assert.equal((await A("POST", `/api/sites/${siteId}/fix-requests/${f.id}/decline`, {})).status, 200);
  assert.deepEqual((await K("POST", "/api/kiosk/punch", p)).body, { held: true });
  assert.deepEqual((await requestFor(p.id)).map((x) => x.status), ["declined"]);

  // Saved the first time, and the tablet was set up again before it heard back: still the same punch.
  const who = await person();
  const ok = queued({ employeeId: who.id, pin: who.pin });
  assert.equal((await K("POST", "/api/kiosk/punch", ok)).body.punch.id, ok.id);
  const again = await K("POST", "/api/kiosk/punch", ok, await device("Set up again"));
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal((await requestFor(ok.id)).length, 0);
});

test("the limit on waiting requests never costs someone a punch, and held punches don't use it up", async () => {
  const who = await person();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const p = queued({ employeeId: who.id, pin: who.pin, at: ago((30 + i) * H) });
    ids.push(p.id);
    assert.deepEqual((await K("POST", "/api/kiosk/punch", p)).body, { held: true }, `punch ${i + 1}`);
  }
  const kept = (await requests()).filter((r) => r.employeeId === who.id && r.status === "pending");
  assert.deepEqual(kept.map((r) => r.queuedId).sort(), [...ids].sort());
  const { todayISO, addDays } = await import("../shared/dates");
  const ask = await K("POST", "/api/kiosk/fix-requests", { pin: who.pin, employeeId: who.id, type: "in", date: addDays(todayISO("America/New_York"), -2), minutes: 540 });
  assert.equal(ask.status, 200, `they can still ask for a fix: ${JSON.stringify(ask.body)}`);
});

test("a queued punch with a wrong PIN is kept as not confirmed, counts toward the lock and reveals nothing", async () => {
  const wrong = [];
  for (let i = 0; i < 5; i++) {
    const p = queued({ pin: "0000", at: ago((10 - i) * MIN) });
    const r = await K("POST", "/api/kiosk/punch", p);
    assert.equal(r.status, 200, `wrong PIN ${i + 1}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body, { held: true }, "the same answer as any other held punch");
    wrong.push(p);
  }
  const waiting = queued({ at: ago(30 * H) });
  const locked = await K("POST", "/api/kiosk/punch", waiting);
  assert.equal(locked.status, 429, "locked after 5 wrong PINs, so the tablet keeps this one and sends it later");
  assert.equal((await requestFor(waiting.id)).length, 0);
  assert.equal((await K("POST", "/api/kiosk/identify", { pin: "1234" })).status, 429, "the lock covers the whole tablet");
  assert.deepEqual((await K("POST", "/api/kiosk/punch", wrong[0])).body, { held: true }, "a repeat of a held punch isn't another guess");
  for (const p of wrong) {
    const [f] = await requestFor(p.id);
    assert.equal(f.unverified, true, "labelled: nobody proved who made it");
    assert.equal(f.employeeName, "Ana Ruiz", "the name that was tapped");
    assert.match(f.refused!, /Wrong PIN/);
  }
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual((await K("POST", "/api/kiosk/punch", waiting)).body, { held: true }, "sent again after the lock");
  assert.ok(!(await requestFor(waiting.id))[0].unverified);
});

test("wrong-PIN punches can't flood the list: past the limit they share one request, and proven ones still get in", async () => {
  const { updateFixRequests } = await import("../server/kioskConfig");
  const { queryAudit } = await import("../server/audit");
  const filler = Array.from({ length: MAX_UNVERIFIED_WAITING }, (_, i): FixRequest => ({
    id: `fr_fill${i}`, employeeId: ben, employeeName: "Ben Lee", type: "in", at: ago(H), note: "", createdAt: ago(H), deviceId: null,
    status: "pending", decidedAt: null, decidedBy: null, reason: "", punchId: null, queuedId: `fill-${i}`, refused: "Wrong PIN.", unverified: true,
  }));
  await updateFixRequests(siteId, (list) => ({ list: [...list, ...filler], result: null }));
  try {
    const p = queued({ employeeId: ben, pin: "0000", at: ago(3 * H) });
    const p2 = queued({ employeeId: ana, pin: "0000", type: "out", at: ago(2 * H) });
    for (const x of [p, p2, p]) assert.deepEqual((await K("POST", "/api/kiosk/punch", x)).body, { held: true });
    assert.equal((await requestFor(p.id)).length, 0, "no row of its own");
    const [extra, ...others] = (await requests()).filter((r) => r.folded);
    assert.equal(others.length, 0, "one row for all of them");
    assert.equal(extra.status, "pending");
    assert.equal(extra.foldedCount, 2, "a repeat isn't counted again");
    assert.deepEqual(extra.folded!.map((x) => [x.id, x.name, x.type, x.at]), [[p.id, "Ben Lee", "in", p.at], [p2.id, "Ana Ruiz", "out", p2.at]]);
    assert.equal((await A("POST", `/api/sites/${siteId}/fix-requests/${extra.id}/approve`, { employeeId: ben })).status, 409, "can't be approved as one punch");
    const line = (await checklist(ago(3 * H), ago(3 * H))).find((i: any) => i.id === "waiting");
    assert.ok(line.names.includes("Ben Lee") && line.names.includes("Ana Ruiz"), JSON.stringify(line));
    assert.equal((await A("POST", `/api/sites/${siteId}/fix-requests/${extra.id}/decline`, {})).status, 200, "a manager can clear it");
    const log = (await queryAudit({ action: "kiosk.fix-request", q: p.at })).entries;
    assert.equal(log.length, 1, "in the activity log too, with the time");
    assert.match(log[0].detail, /Ben Lee/);
    assert.match(log[0].detail, /Clock in/);
    assert.match(log[0].detail, /Wrong PIN/);
    const proven = queued({ employeeId: ben, pin: "5678", at: ago(40 * H) });
    await K("POST", "/api/kiosk/punch", proven);
    assert.equal((await requestFor(proven.id)).length, 1);
  } finally {
    await updateFixRequests(siteId, (list) => ({ list: list.filter((r) => !r.id.startsWith("fr_fill")), result: null }));
  }
});

// ── Before payroll ────────────────────────────────────────────────────────────
test("the checklist before payroll names everyone whose punches still wait, held or asked for, until they're decided", async () => {
  const held = await person();
  const asked = await person();
  for (const [type, h] of [["in", 34], ["out", 26]] as const) await K("POST", "/api/kiosk/punch", queued({ employeeId: held.id, pin: held.pin, type, at: ago(h * H) }));
  const { instantToLocal } = await import("../shared/dates");
  const local = instantToLocal(ago(30 * H), await zone());
  assert.equal((await K("POST", "/api/kiosk/fix-requests", { pin: asked.pin, employeeId: asked.id, type: "in", date: local.date, minutes: local.minutes })).status, 200);
  const waiting = async () => (await checklist(ago(48 * H), ago(0))).find((i: any) => i.id === "waiting");
  const line = await waiting();
  assert.ok(line, "there's a line for them");
  assert.equal(line.severity, "fix");
  assert.equal(line.href, "/live");
  assert.ok(line.names.includes(held.name) && line.names.includes(asked.name), JSON.stringify(line.names));
  assert.match(line.title, /waiting on Live/);
  // Renamed since: named as they are now
  assert.equal((await A("PUT", `/api/sites/${siteId}/employees/${held.id}`, { name: "Rena Now" })).status, 200);
  const names = (await waiting()).names;
  assert.ok(names.includes("Rena Now") && !names.includes(held.name), names.join());
  // Even when the location's hours no longer come from the time clock
  await A("PUT", `/api/sites/${siteId}`, { timeSource: "square" });
  try { assert.ok((await waiting())?.names.includes("Rena Now")); } finally { await A("PUT", `/api/sites/${siteId}`, { timeSource: "kiosk" }); }
  for (const r of await requests()) if ([held.id, asked.id].includes(r.employeeId)) await A("POST", `/api/sites/${siteId}/fix-requests/${r.id}/decline`, {});
  const after = (await waiting())?.names ?? [];
  assert.ok(!after.includes("Rena Now") && !after.includes(asked.name), "gone once decided");
});

// ── Approving for the right person ────────────────────────────────────────────
const list = async (id: string) => (await A("GET", `/api/sites/${siteId}/fix-requests`)).body.find((r: any) => r.queuedId === id);
const approve = async (id: string, body: unknown = {}) => A("POST", `/api/sites/${siteId}/fix-requests/${(await list(id)).id}/approve`, body);

test("a held punch of someone removed since is approved for the person the manager chooses, never by itself", async () => {
  const { queryAudit } = await import("../server/audit");
  const was = await person();
  const p1 = queued({ employeeId: was.id, pin: was.pin, at: ago(34 * H) });
  const p2 = queued({ employeeId: was.id, pin: was.pin, type: "out", at: ago(30 * H) });
  for (const p of [p1, p2]) await K("POST", "/api/kiosk/punch", p);
  assert.equal((await A("DELETE", `/api/sites/${siteId}/employees/${was.id}`)).status, 200);
  assert.deepEqual((await list(p1.id)).choose, { preselect: null }, "nobody has that name now");
  const none = await approve(p1.id);
  assert.equal(none.status, 409);
  assert.equal(none.body.code, "choose");
  assert.match(none.body.error, /Choose who/);

  const back = (await A("POST", `/api/sites/${siteId}/employees`, { name: was.name, samePerson: true })).body.id;
  assert.notEqual(back, was.id);
  assert.equal((await list(p1.id)).choose.preselect, back, "one person has that name: suggested");
  assert.equal((await approve(p1.id)).status, 409, "but never attached without the manager's choice");
  const site2 = (await A("POST", "/api/sites", { name: "Uptown" })).body.id;
  const elsewhere = (await A("POST", `/api/sites/${site2}/employees`, { name: was.name })).body.id;
  for (const employeeId of [elsewhere, "nobody", was.id]) {
    const r = await approve(p1.id, { employeeId });
    assert.ok([404, 409].includes(r.status), `${employeeId}: ${r.status}`);
  }
  assert.equal((await list(p1.id)).status, "pending");
  for (const p of [p1, p2]) {
    const r = await approve(p.id, { employeeId: back });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.givenTo, { id: back, name: was.name });
    assert.equal((await savedPunch(r.body.punchId))?.employeeId, back);
  }
  const [entry] = (await queryAudit({ action: "kiosk.fix-request.approve", q: back })).entries;
  assert.ok(entry, "the choice is in the activity log");
  assert.match(entry.detail, /no longer on the list/);
  assert.match(entry.detail, /Clock out \(saved offline\)/, "and called what it is");
  assert.doesNotMatch(entry.detail, /Forgot/);
});

test("only an exact match with one person is suggested, former names included; someone still on the list can't be swapped", async () => {
  const was = await person();
  const p = queued({ employeeId: was.id, pin: was.pin, at: ago(34 * H) });
  await K("POST", "/api/kiosk/punch", p);
  await A("DELETE", `/api/sites/${siteId}/employees/${was.id}`);
  const near = (await A("POST", `/api/sites/${siteId}/employees`, { name: `${was.name} Jr` })).body.id;
  assert.equal((await list(p.id)).choose.preselect, null, "a similar name isn't enough");
  const back = (await A("POST", `/api/sites/${siteId}/employees`, { name: was.name, samePerson: true })).body.id;
  assert.equal((await A("PUT", `/api/sites/${siteId}/employees/${back}`, { name: "Newly Named" })).status, 200);
  assert.equal((await list(p.id)).choose.preselect, back, "renamed since they came back");
  // Someone still on the list, renamed since: it stays theirs, under the new name
  const stays = await person();
  const q = queued({ employeeId: stays.id, pin: stays.pin, at: ago(34 * H) });
  await K("POST", "/api/kiosk/punch", q);
  await A("PUT", `/api/sites/${siteId}/employees/${stays.id}`, { name: "Stays Renamed" });
  assert.equal((await list(q.id)).nameNow, "Stays Renamed");
  assert.equal((await list(q.id)).choose, undefined);
  assert.equal((await approve(q.id, { employeeId: near })).status, 409);
  const ok = await approve(q.id);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await savedPunch(ok.body.punchId))?.employeeName, "Stays Renamed");
});

test("approving a held punch makes it worked time, with the reason kept in the note", async () => {
  const who = await person();
  const p1 = queued({ employeeId: who.id, pin: who.pin, at: ago(34 * H) });
  const p2 = queued({ employeeId: who.id, pin: who.pin, type: "out", at: ago(30 * H) });
  for (const p of [p1, p2]) await K("POST", "/api/kiosk/punch", p);
  for (const p of [p1, p2]) {
    const [f] = await requestFor(p.id);
    const r = await A("POST", `/api/sites/${siteId}/fix-requests/${f.id}/approve`, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const punch = await savedPunch(r.body.punchId);
    assert.equal(punch?.at, p.at);
    assert.equal(punch?.employeeId, who.id);
    assert.match(punch!.note, /offline/);
    assert.match(punch!.note, /24 hours/);
  }
});

test("a photo refusal of a just-queued punch keeps its answer, but the punch is kept too", async () => {
  const cam = await device("Camera", true);
  const who = await person();
  const p = queued({ employeeId: who.id, pin: who.pin, at: ago(30_000), photo: null });
  const r = await K("POST", "/api/kiosk/punch", p, cam);
  assert.equal(r.status, 422);
  assert.equal(r.body.code, "photo");
  assert.equal(r.body.held, true, "tells the tablet it's recorded");
  const [f] = await requestFor(p.id);
  assert.match(f.refused!, /photo/i);
  // A photo or station the server can't use doesn't cost an older queued punch
  const big = queued({ employeeId: who.id, pin: who.pin, photo: "x".repeat(300_001), station: "s".repeat(90) });
  const kept = await K("POST", "/api/kiosk/punch", big, cam);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.punch?.photo, "none");
});

test("a live punch is refused exactly as before, and leaves no request", async () => {
  const who = await person();
  const before = (await requests()).length;
  const live = (over: Record<string, unknown> = {}) => K("POST", "/api/kiosk/punch", { id: randomUUID(), type: "in", pin: who.pin, employeeId: who.id, ...over });
  const pin = await live({ pin: "0000" });
  assert.equal(pin.status, 403);
  assert.equal(pin.body.code, "pin");
  assert.equal(pin.body.triesLeft, 4);
  const order = await live({ type: "out" });
  assert.equal(order.status, 409);
  assert.equal(order.body.code, "state");
  assert.equal(order.body.error, "You're not clocked in yet.");
  assert.equal(order.body.suggest, "in");
  assert.equal((await K("POST", "/api/kiosk/punch", { id: randomUUID(), type: "in", ticket: "x.y" })).status, 401);
  assert.equal((await K("POST", "/api/kiosk/punch", { id: "bad id!", type: "in", pin: who.pin })).status, 400);
  assert.equal((await requests()).length, before);
});

test("the tablet's timed-out live punch, sent again from its queue under the same id, is one punch", async () => {
  const who = await person();
  const id = randomUUID();
  assert.equal((await K("POST", "/api/kiosk/punch", { id, type: "in", pin: who.pin, employeeId: who.id })).status, 200);
  const again = await K("POST", "/api/kiosk/punch", queued({ id, employeeId: who.id, pin: who.pin, at: ago(1000) }));
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal((await requestFor(id)).length, 0);
});

// ── Tablet: a queued punch stays until the server has recorded it ────────────
type Answer = { status: number; body: unknown };
/** Run `fn` with the server's answers stubbed; returns the punch ids sent, each with the pairing token used. */
async function withAnswers(answer: (body: any, token: string) => Answer, fn: () => Promise<void>): Promise<{ id: string; token: string }[]> {
  const real = globalThis.fetch;
  const sent: { id: string; token: string }[] = [];
  globalThis.fetch = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    sent.push({ id: body.id, token: init.headers["X-Kiosk-Token"] });
    const a = answer(body, init.headers["X-Kiosk-Token"]);
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  try { await fn(); } finally { globalThis.fetch = real; }
  return sent;
}
const item = (id: string, over: Record<string, unknown> = {}) => ({ id, type: "in" as const, employeeId: "e1", name: "Ana Ruiz", pin: "1234", at: ago(MIN), tries: 0, ...over });
const saved = (b: any): Answer => ({ status: 200, body: { punch: { id: b.id, type: b.type, at: b.at } } });

test("tablet: a refused punch the server hasn't recorded stays in the queue, and the rest are still sent", async () => {
  const { flushQueue, queue, token: pairing } = await import("../client/src/kiosk/api");
  pairing.set("tok");
  queue.save([item("a"), item("b"), item("c")]);
  const answer = (b: any): Answer => (b.id === "a" ? { status: 403, body: { error: "That PIN didn't match.", code: "pin" } } : saved(b));
  await withAnswers(answer, async () => {
    const r = await flushQueue();
    assert.equal(r.sent, 2);
    assert.equal(r.remaining, 1, "the refused one is still on the tablet");
    assert.deepEqual(r.refused.map((x) => [x.item.id, x.message]), [["a", "That PIN didn't match."]]);
  });
  assert.deepEqual(queue.all().map((x) => x.id), ["a"], "still on the tablet");
  // Not sent every minute (each wrong PIN counts toward the lock), but "Send now" does.
  assert.equal((await withAnswers(answer, async () => { await flushQueue(); })).length, 0);
  assert.equal((await withAnswers(answer, async () => { await flushQueue({ force: true }); })).length, 1);
  queue.save([]);
});

test("tablet: a punch the server kept for a manager is done, whatever the status", async () => {
  const { flushQueue, queue } = await import("../client/src/kiosk/api");
  queue.save([item("a"), item("b", { name: "Ben Lee" }), item("c")]);
  await withAnswers((b) => (b.id === "a" ? { status: 200, body: { held: true } } : b.id === "b" ? { status: 422, body: { error: "Face not detected.", code: "photo", held: true } } : { status: 200, body: { duplicate: true } }), async () => {
    const r = await flushQueue();
    assert.deepEqual(r.held.map((x) => x.name), ["Ana Ruiz", "Ben Lee"]);
    assert.equal(r.sent, 1);
    assert.equal(r.refused.length, 0);
  });
  assert.deepEqual(queue.all(), []);
});

test("tablet: a 200 that isn't the server's own answer (a Wi-Fi sign-in page) doesn't count as sent", async () => {
  const { flushQueue, queue } = await import("../client/src/kiosk/api");
  queue.save([item("a"), item("b")]);
  const sent = await withAnswers(() => ({ status: 200, body: "<html>Sign in to Wi-Fi</html>" }), async () => { assert.equal((await flushQueue()).remaining, 2); });
  assert.equal(sent.length, 1, "stops there, like any lost connection");
  assert.deepEqual(queue.all().map((x) => x.id), ["a", "b"]);
  queue.save([]);
});

test("tablet: setting it up again keeps unsent punches, and never sends them to another location", async () => {
  const { cache, flushQueue, queue, switchPairing, token: pairing } = await import("../client/src/kiosk/api");
  pairing.set("old");
  cache.set({ site: { id: "s1" } } as any);
  queue.save([item("a", { siteId: "s1" }), item("b", { siteId: "s1" })]);
  const first = await withAnswers((b) => (b.id === "a" ? saved(b) : { status: 503, body: {} }), async () => { await switchPairing("new"); });
  assert.deepEqual(first.map((x) => [x.id, x.token]), [["a", "old"], ["b", "old"]], "sent under the old pairing first");
  assert.equal(pairing.get(), "new");
  assert.deepEqual(queue.all().map((x) => x.id), ["b"], "the unsent one is kept");
  assert.equal((await withAnswers(saved, async () => { assert.equal((await flushQueue({ siteId: "s2" })).remaining, 1); })).length, 0, "another location: kept, not sent");
  const same = await withAnswers(saved, async () => { assert.equal((await flushQueue({ siteId: "s1" })).remaining, 0); });
  assert.deepEqual(same, [{ id: "b", token: "new" }]);
  // Paired while offline, so it never learned which location that pairing was for: don't guess.
  queue.save([item("c", { siteId: "s1" })]);
  cache.set(null as any);
  assert.equal((await withAnswers(saved, async () => { await switchPairing("newer"); })).length, 0, "not sent to a location it can't name");
  assert.deepEqual(queue.all().map((x) => x.id), ["c"]);
  queue.save([]);
});
