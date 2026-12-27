// /api/health decides whether an update is kept or rolled back (deploy/lib/common.sh) and
// whether Mission Control raises an alarm. It must fail when the database can't be used, and
// must not fail for a short hiccup or on a brand-new server.
import { test, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-health-"));
process.env.DATA_DIR = dir;
process.env.BACKUPS = "off";
delete process.env.SUPABASE_URL;

const HEALTHY = { ok: true, db: { connected: true, kind: "sqlite" } };
let server: Server;
let base = "";
let dbMod: typeof import("../server/db");
let sqlite: typeof import("../server/db/sqlite");
const port = (s: Server) => (s.address() as AddressInfo).port;
const listen = (s: Server) => new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));

async function health() {
  const res = await fetch(`${base}/api/health`);
  return { status: res.status, body: await res.json() as any };
}
/** Let `seconds` pass (only the clock the app measures with; nothing waits). */
const pass = (seconds: number) => { skipped += seconds * 1000; };
const realNow = performance.now.bind(performance);
let skipped = 0;
/** The updater's own check (health_ok in deploy/lib/common.sh) against this server. */
async function updaterSaysHealthy() {
  const common = path.join(import.meta.dirname, "..", "deploy", "lib", "common.sh");
  const { stdout } = await promisify(execFile)("bash", ["-c", `source "${common}"; app_port() { echo ${port(server)}; }; health_ok && echo yes || echo no`], { encoding: "utf8" });
  return stdout.trim() === "yes";
}
/** A database with payroll data in it, from before the last schema change. */
function oldDatabase() {
  const d = new Database(path.join(dir, "payroll.db"));
  sqlite.MIGRATIONS[0].up(d);
  d.pragma("user_version = 1");
  d.exec("insert into recent_uploads (id, filename, created_at) values ('old-1', 'kept.csv', '2026-01-01T00:00:00Z')");
  d.close();
}
const file = () => path.join(dir, "payroll.db");
/** Another program with the same database open. */
function other(run: (d: Database.Database) => void) { const d = new Database(file()); try { run(d); } finally { d.close(); } }
const copies = () => (fs.existsSync(path.join(dir, "backups")) ? fs.readdirSync(path.join(dir, "backups")) : []).filter((f) => f.startsWith("before-migration-"));

before(async () => {
  const express = (await import("express")).default;
  dbMod = await import("../server/db");
  sqlite = await import("../server/db/sqlite");
  const app = express();
  (await import("../server/routes")).registerRoutes(app);
  server = createServer(app);
  await listen(server);
  base = `http://127.0.0.1:${port(server)}`;
});
beforeEach(() => { skipped = 0; mock.method(performance, "now", () => realNow() + skipped); });
afterEach(() => {
  mock.restoreAll();
  // Every test starts as a server that was just installed.
  dbMod.closeDatabase();
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  dbMod.closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a brand-new server is healthy before anyone has set it up", async () => {
  await dbMod.initDatabase();
  assert.equal((await (await fetch(`${base}/api/auth/status`)).json() as any).setupRequired, true);
  assert.deepEqual(await health(), { status: 200, body: HEALTHY });
  assert.equal(await updaterSaysHealthy(), true);
});

test("a failed migration is not healthy, so the updater rolls back", async () => {
  oldDatabase();
  const broken = { version: 99, name: "broken", up: () => { throw new Error("this migration is broken"); } };
  sqlite.MIGRATIONS.push(broken);
  mock.method(console, "error", () => undefined);
  try {
    await dbMod.initDatabase();
    // Nothing about the reason, the file or the server in a page anyone can open.
    assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: false, kind: "sqlite" } } });
    assert.equal(await updaterSaysHealthy(), false);
  } finally { sqlite.MIGRATIONS.splice(sqlite.MIGRATIONS.indexOf(broken), 1); }
  // Once the cause is gone the next check connects again by itself, with the data still there.
  pass(10);
  assert.deepEqual(await health(), { status: 200, body: HEALTHY });
  assert.equal((await (await dbMod.db()).getTimesheet("old-1"))?.filename, "kept.csv");
});

test("a failed migration leaves one copy of the database, however often it is tried again", async () => {
  oldDatabase();
  const broken = { version: 99, name: "broken", up: () => { throw new Error("this migration is broken"); } };
  sqlite.MIGRATIONS.push(broken);
  mock.method(console, "error", () => undefined);
  try {
    await dbMod.initDatabase();
    for (let i = 0; i < 3; i++) {
      pass(10);
      await Promise.all([health(), ...Array.from({ length: 4 }, () => fetch(`${base}/api/auth/status`))]);
    }
    assert.equal(copies().length, 1);
  } finally { sqlite.MIGRATIONS.splice(sqlite.MIGRATIONS.indexOf(broken), 1); }
});

test("a database file that can't be opened is not healthy", async () => {
  fs.writeFileSync(path.join(dir, "payroll.db"), "");
  mock.method(console, "error", () => undefined);
  await dbMod.initDatabase();
  assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: false, kind: "sqlite" } } });
});

test("a short hiccup in a working app stays healthy; a database that stays unusable does not", async () => {
  await dbMod.initDatabase();
  assert.equal((await health()).status, 200);
  const down = () => other((d) => d.exec("alter table app_settings rename to gone"));
  const repair = () => other((d) => d.exec("alter table gone rename to app_settings"));
  mock.method(console, "error", () => undefined);

  down();
  for (let s = 0; s <= 30; s += 10) { pass(10); assert.equal((await health()).status, 200, `${s} s into a hiccup`); }
  repair();
  pass(10);
  assert.equal((await health()).status, 200);

  // Checked rarely (every 5 minutes), one bad moment is still only a hiccup.
  pass(300);
  down();
  assert.equal((await health()).status, 200, "the count starts again after a good check");
  pass(70);
  assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: true, kind: "sqlite" } } });
  assert.equal(await updaterSaysHealthy(), false);

  repair();
  pass(10);
  assert.deepEqual(await health(), { status: 200, body: HEALTHY }, "healthy again as soon as it works");
});

test("a database that doesn't answer never holds the page up", async () => {
  await dbMod.initDatabase();
  assert.equal((await health()).status, 200);
  let answer = () => {};
  mock.method(await dbMod.db(), "check", () => new Promise<void>((r) => { answer = r; }));
  pass(10);
  const t = Date.now();
  assert.equal((await health()).status, 200);
  assert.ok(Date.now() - t < 2900, "the shortest limit among the callers is 3 seconds");
  answer();
});

test("many visitors cause few database checks", async () => {
  await dbMod.initDatabase();
  await health();
  const checks = mock.method(await dbMod.db(), "check");
  pass(10);
  await Promise.all(Array.from({ length: 20 }, health));
  assert.equal(checks.mock.callCount(), 1);
});

// ── Read, but not saved to ───────────────────────────────────────────────────
/** A working app where `breakIt` stops saving: fine for a short while, then not, and fine again after `repair`. */
async function breaksWhileRunning(breakIt: () => void, repair: () => void) {
  mock.method(console, "error", () => undefined);
  await dbMod.initDatabase();
  assert.equal((await health()).status, 200);
  breakIt();
  try {
    pass(10);
    assert.equal((await health()).status, 200, "a short hiccup");
    pass(61);
    assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: true, kind: "sqlite" } } }, "over a minute");
  } finally { repair(); }
  pass(10);
  assert.deepEqual(await health(), { status: 200, body: HEALTHY }, "after the repair");
}
const root = process.getuid?.() === 0 && "root may write read-only files";
/** The disk as the app sees it. */
const disk = (x: { blocks: number; bavail: number }) => mock.method(fs, "statfsSync", () => ({ type: 0, bsize: 4096, bfree: 0, files: 0, ffree: 0, ...x }));

test("the timesheets table is missing: not healthy", async () => {
  await dbMod.initDatabase();
  dbMod.closeDatabase();
  other((d) => d.exec("alter table recent_uploads rename to gone"));
  mock.method(console, "error", () => undefined);
  await dbMod.initDatabase();
  assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: true, kind: "sqlite" } } });
  assert.equal(await updaterSaysHealthy(), false);
});

test("the timesheets table disappears while the app runs", () =>
  breaksWhileRunning(() => other((d) => d.exec("alter table recent_uploads rename to gone")), () => other((d) => d.exec("alter table gone rename to recent_uploads"))));

test("a read-only database file: not healthy, and a restart puts it right", { skip: root }, async () => {
  await dbMod.initDatabase();
  dbMod.closeDatabase();
  fs.chmodSync(file(), 0o444);
  mock.method(console, "error", () => undefined);
  await dbMod.initDatabase();
  await assert.rejects(async () => (await dbMod.db()).setSetting("a", "1"), "nothing can be saved");
  assert.equal((await health()).status, 503);
  // Starting makes the file writable again (the app owns it), for the next time it is opened.
  dbMod.closeDatabase();
  await dbMod.initDatabase();
  assert.deepEqual(await health(), { status: 200, body: HEALTHY });
});

test("the database file becomes read-only while the app runs", { skip: root }, () =>
  breaksWhileRunning(() => fs.chmodSync(file(), 0o444), () => fs.chmodSync(file(), 0o600)));

test("the disk is full: a new start is not healthy, a working app has its minute", async () => {
  let full = disk({ blocks: 1_000_000, bavail: 10 });
  mock.method(console, "error", () => undefined);
  await dbMod.initDatabase();
  assert.equal((await health()).status, 503);
  full.mock.restore();
  dbMod.closeDatabase();
  await breaksWhileRunning(() => { full = disk({ blocks: 1_000_000, bavail: 10 }); }, () => full.mock.restore());
});

test("a disk that doesn't say how full it is counts as fine", async () => {
  disk({ blocks: 0, bavail: 0 });
  await dbMod.initDatabase();
  assert.equal((await health()).status, 200);
  mock.method(fs, "statfsSync", () => { throw new Error("not supported"); });
  pass(100);
  await health();
  pass(100);
  assert.equal((await health()).status, 200);
});

test("another program saving for a long time is no alarm, and the app doesn't wait for it", async () => {
  await dbMod.initDatabase();
  const d = new Database(file());
  try {
    d.exec("begin immediate; insert into app_settings (key, value) values ('long', 'import')");
    const t = Date.now();
    for (let i = 0; i < 4; i++) { assert.equal((await health()).status, 200); pass(30); }
    assert.ok(Date.now() - t < 2000, "the app would stand still while it waits for the lock");
  } finally { d.exec("rollback"); d.close(); }
});

test("checks leave nothing in the database, its folder or its backups", async () => {
  await dbMod.initDatabase();
  const store = await dbMod.db();
  await store.setSetting("sites", "x".repeat(2_000_000)); // big enough for a copy to take many steps
  const files = () => fs.readdirSync(dir).sort();
  const bytes = () => ["", "-wal"].map((x) => fs.readFileSync(file() + x).toString("base64"));
  const copy = async (name: string) => { const to = path.join(os.tmpdir(), `${path.basename(dir)}-${name}.db`); await store.snapshotTo!(to); const b = fs.readFileSync(to).toString("base64"); fs.rmSync(to); return b; };
  const before = { files: files(), bytes: bytes(), settings: await store.allSettings(), copy: await copy("a") };
  let copying = true;
  const during = copy("b").finally(() => { copying = false; });
  let checks = 0;
  while (copying || checks < 20) { pass(10); assert.equal((await health()).status, 200); checks++; }
  assert.ok((await during) === before.copy, "a copy made during the checks is the same");
  assert.deepEqual(files(), before.files);
  assert.ok(bytes().every((b, i) => b === before.bytes[i]), "the database is the same, byte for byte");
  assert.deepEqual(await store.allSettings(), before.settings);
});

test("Supabase: a missing timesheets table counts, and checks never write", async () => {
  let gone = false;
  const asked: string[] = [];
  const supabase = createServer((req, res) => {
    const missing = gone && req.url!.includes("/recent_uploads");
    asked.push(req.method!);
    res.writeHead(missing ? 404 : 200, { "content-type": "application/json" });
    res.end(missing ? `{"code":"PGRST205","message":"Could not find the table"}` : "[]");
  });
  await listen(supabase);
  const { saveConfig } = await import("../server/config");
  mock.method(console, "error", () => undefined);
  try {
    saveConfig({ database: { kind: "supabase", url: `http://127.0.0.1:${port(supabase)}`, key: "invented-key-for-this-test" } });
    await dbMod.initDatabase();
    assert.equal((await health()).status, 200);
    gone = true;
    pass(10);
    assert.equal((await health()).status, 200);
    pass(61);
    assert.equal((await health()).status, 503);
    gone = false;
    pass(10);
    assert.equal((await health()).status, 200);
    assert.deepEqual([...new Set(asked)], ["GET"]);
  } finally {
    saveConfig({ database: undefined });
    supabase.closeAllConnections();
    await new Promise<void>((r) => supabase.close(() => r()));
  }
});

test("Supabase down while the app starts: not healthy, then healthy by itself when it is back", async () => {
  let up = false;
  const supabase = createServer((_req, res) => { res.statusCode = up ? 200 : 503; res.setHeader("content-type", "application/json"); res.end(up ? "[]" : `{"message":"down"}`); });
  await listen(supabase);
  const { saveConfig } = await import("../server/config");
  mock.method(console, "error", () => undefined);
  try {
    saveConfig({ database: { kind: "supabase", url: `http://127.0.0.1:${port(supabase)}`, key: "invented-key-for-this-test" } });
    await dbMod.initDatabase();
    assert.deepEqual(await health(), { status: 503, body: { ok: false, db: { connected: false, kind: "supabase" } } });
    up = true;
    pass(10);
    assert.deepEqual(await health(), { status: 200, body: { ok: true, db: { connected: true, kind: "supabase" } } });
  } finally {
    saveConfig({ database: undefined });
    supabase.closeAllConnections();
    await new Promise<void>((r) => supabase.close(() => r()));
  }
});
