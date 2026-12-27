// "Mark as final" shows that it's checking, then says when punches in the period are still
// waiting for a manager, or when the time clock has hours the timesheet lacks.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import type { ClockShift } from "../shared/payrollChecklist";
import type { Shift, Site, TimesheetDoc } from "../shared/schema";

// Just enough of a browser page for the request helper.
const target = { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
Object.assign(globalThis, { window: { ...target, setTimeout, clearTimeout, location: { protocol: "http:", href: "http://x/", hash: "" } } });
const { checkClosing, confirmFinal, takeCheck, withClockShifts } = await import("../client/src/lib/closing");

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
let asked: string[] = [];
type Reply = { body: unknown; status?: number };
/** Answer each request by what its address contains. */
const server = (replies: Record<string, Reply>) => {
  asked = [];
  globalThis.fetch = (async (u: any) => {
    asked.push(String(u));
    const r = Object.entries(replies).find(([k]) => String(u).includes(k))?.[1] ?? { body: { error: "no" }, status: 500 };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
};
const waiting = { id: "waiting", title: "2 punches are waiting on Live", detail: "Ana Ruiz. They aren't in the hours until a manager approves them." };
const shift = (id: string, employee: string, date: string, over: Partial<Shift> = {}): Shift => ({ id, employee, date, start: 540, end: 1020, breakMinutes: 0, role: "", source: "kiosk", note: "", ...over });
const onClock = (id: string, employee: string, date: string, doneAt: string, over: Partial<ClockShift> = {}): ClockShift => ({ ...shift(id, employee, date), employeeId: `e-${employee}`, names: [employee], doneAt, correctedAt: null, ...over });
const ana = onClock("ki_a", "Ana Ruiz", "2026-01-05", "2026-01-05T22:00:00Z");
const ben = onClock("ki_b", "Ben Lee", "2026-01-06", "2026-01-12T15:00:00Z"); // approved a week later
const draft = (shifts: Shift[], over: Partial<TimesheetDoc> = {}) => ({ siteId: "s1", status: "draft", shifts, employees: [], manualEmployees: [], ...over }) as unknown as TimesheetDoc;
const checklist = (items: unknown[], clock: ClockShift[] | undefined, timeSource = "kiosk"): Reply => ({ body: { items, timeSource, ...(clock ? { clock } : {}) } });
const period = { siteId: "s1", start: "2026-01-05", end: "2026-01-11" };
/** Every part of what a dialog says (React elements, not rendered). */
const parts = (node: any): any[] => (Array.isArray(node) ? node.flatMap(parts) : node && typeof node === "object" ? [node, ...parts(node.props?.children)] : node == null || node === false ? [] : [String(node)]);
const text = (node: any) => parts(node).filter((x) => typeof x === "string").join(" ");
const button = (o: any) => parts(o.description).find((x) => x.props?.["data-testid"] === "button-closing-fix");

/** A stand-in for the confirm dialog: `press` decides what's pressed on each one shown (undefined: nothing yet). */
function dialogs(press: (o: any, i: number) => boolean | undefined) {
  const shown: any[] = [];
  const confirm = (o: any) => new Promise<boolean>((done) => { shown.push(o); const v = press(o, shown.length - 1); if (v !== undefined) setTimeout(() => done(v), 0); });
  return { shown, confirm };
}
const checking = (o: any) => /Checking/.test(o.confirmLabel);

test("hours the time clock has and the timesheet lacks are named before payroll is closed", async () => {
  server({ checklist: checklist([], [ana, ben]) });
  const d = dialogs((o) => (checking(o) ? undefined : false));
  assert.equal(await confirmFinal(d.confirm, { title: "Mark as final?", isOwner: true, ...period, doc: draft([ana]) } as any), false);
  const last = d.shown[d.shown.length - 1];
  assert.match(text(last.description), /1 time clock shift isn't in this timesheet\. Ben Lee \(8 h\)\./);
  assert.equal(last.confirmLabel, "Mark as final anyway");
  assert.match(asked.join(), /\/api\/sites\/s1\/timeclock\/checklist\?start=2026-01-05&end=2026-01-11/);
});

test("it shows at once that it's checking; a second press does nothing, and cancelling stops", async () => {
  let answer!: () => void;
  const gate = new Promise<void>((r) => { answer = r; });
  globalThis.fetch = (async () => { await gate; return new Response(JSON.stringify({ items: [], timeSource: "kiosk", clock: [ana] }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch;
  const o = { title: "Mark as final?", isOwner: true, ...period, doc: draft([ana]) };
  const d = dialogs((x, i) => (checking(x) ? (i === 0 ? true : undefined) : true));
  const first = confirmFinal(d.confirm, o);
  // Not in the same moment: the Enter that chose it in a menu would also press the dialog's Cancel.
  assert.equal(d.shown.length, 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(d.shown.length >= 1, "well before any answer");
  assert.match(text(d.shown[0].description), /Checking/);
  assert.equal(await confirmFinal(d.confirm, o), false, "a second press");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(d.shown.every(checking), "pressing its button early doesn't close payroll");
  answer();
  assert.equal(await first, true);
  assert.match(text(d.shown[d.shown.length - 1].description), /^This locks the timesheet/, "nothing else in it when all is well");
  assert.equal(d.shown[d.shown.length - 1].confirmLabel, "Mark as final");
  // Cancelled while checking: nothing more is asked, and it can be pressed again.
  globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
  const c = dialogs(() => false);
  assert.equal(await confirmFinal(c.confirm, o), false);
  assert.equal(c.shown.length, 1);
  assert.equal(await confirmFinal(c.confirm, o), false);
  assert.equal(c.shown.length, 2);
});

test("punches waiting on Live are named; with everything in, there's no warning", async () => {
  server({ checklist: checklist([{ id: "unapproved", title: "x", detail: "y" }, waiting], [ana]) });
  assert.deepEqual((await checkClosing({ ...period, doc: draft([ana]) })).lines, [`${waiting.title}. ${waiting.detail}`]);
  server({ checklist: checklist([{ id: "unapproved", title: "x", detail: "y" }], [ana]) });
  assert.deepEqual(await checkClosing({ ...period, doc: draft([ana]) }), { lines: [], missing: [] }, "all in");
  // Hours from Square: nothing to compare with.
  server({ checklist: checklist([], undefined, "square") });
  assert.deepEqual((await checkClosing({ ...period, doc: draft([]) })).lines, []);
  server({});
  assert.deepEqual((await checkClosing({ ...period, start: "", end: "" })).lines, [], "no dates: nothing to check");
});

test("a forgotten clock-out or someone still clocked in is named too", async () => {
  const items = [{ id: "working", title: "1 person is still clocked in", detail: "Ben Lee." }, { id: "punch-problems", title: "1 punch problem to fix", detail: "no clock-out" }, { id: "review", title: "x", detail: "y" }];
  server({ checklist: checklist(items, [ana]) });
  assert.deepEqual((await checkClosing({ ...period, doc: draft([ana]) })).lines, ["1 person is still clocked in. Ben Lee.", "1 punch problem to fix. no clock-out"]);
});

test("payroll in two timesheets: the other one's shifts aren't offered, and one that's paid is named", async () => {
  const other = (final: boolean) => [{ id: "t1", label: "Kitchen", final: false, shifts: [ana] }, { id: "t2", label: "Floor", final, shifts: [ben] }];
  const reply = (final: boolean, timeSource = "kiosk") => server({ checklist: { body: { items: [], timeSource, ...(timeSource === "square" ? {} : { clock: final ? [ana] : [ana, ben] }), sheets: other(final) } }, "/api/timesheets/t1": { body: { doc: draft([ana, ben]), createdAt: null } } });
  reply(false);
  const r = await checkClosing({ ...period, id: "t1", doc: draft([ana]) });
  assert.deepEqual(r.missing, []);
  assert.match(r.lines.join(), /in another open timesheet\. Ben Lee in “Floor”/);
  for (const source of ["kiosk", "square"]) {
    reply(true, source);
    assert.match((await checkClosing({ ...period, id: "t1", doc: draft([ana, ben]) })).lines.join(), /already paid on a closed timesheet/, source);
    assert.match((await checkClosing({ ...period, id: "t1" })).lines.join(), /already paid on a closed timesheet/, `${source}, from the list`);
    assert.deepEqual((await checkClosing({ ...period, id: "t1", doc: draft([ana]) })).lines, [], source);
  }
  // Open already, and can't be changed: no button that would only open it again.
  server({ checklist: checklist([], [ana, ben]) });
  const d = dialogs((x) => (checking(x) ? undefined : false));
  await confirmFinal(d.confirm, { title: "Mark as final?", isOwner: true, ...period, id: "t1", doc: draft([ana]) });
  assert.equal(button(d.shown[1]), undefined);
});

test("from the list, the saved timesheet is checked", async () => {
  server({ checklist: checklist([], [ana, ben]), "/api/timesheets/t1": { body: { doc: draft([ana]), createdAt: "2026-01-12T09:00:00Z" } } });
  const r = await checkClosing({ ...period, id: "t1" });
  assert.deepEqual(r.missing.map((s) => s.id), ["ki_b"]);
  // The way to it: the timesheet opens with its checklist up, once, and only when asked for.
  const o = { title: "Mark as final?", isOwner: true, ...period, id: "t1" };
  let d = dialogs((x) => (checking(x) ? undefined : false));
  await confirmFinal(d.confirm, o);
  assert.equal(takeCheck("t1"), false);
  d = dialogs((x) => { if (checking(x)) return undefined; button(x).props.onClick(); return false; });
  assert.equal(await confirmFinal(d.confirm, o), false);
  assert.match(text(button(d.shown[1])), /Open the timesheet/);
  assert.match((globalThis as any).window.location.hash, /\/timesheet\/t1$/);
  assert.equal(takeCheck("other"), false);
  assert.equal(takeCheck("t1"), true);
  assert.equal(takeCheck("t1"), false);
});

test("in the timesheet, the dialog's button adds the missing hours instead of closing", async () => {
  server({ checklist: checklist([], [ana, ben]) });
  const added: string[][] = [];
  const o = { title: "Mark as final?", isOwner: true, ...period, doc: draft([ana]), onAdd: (s: ClockShift[]) => added.push(s.map((x) => x.id)) };
  const d = dialogs((x) => { if (checking(x)) return undefined; button(x).props.onClick(); return false; });
  assert.equal(await confirmFinal(d.confirm, o), false);
  assert.match(text(button(d.shown[1])), /Add it/);
  assert.deepEqual(added, [["ki_b"]]);
  const cancel = dialogs((x) => (checking(x) ? undefined : false));
  await confirmFinal(cancel.confirm, o);
  assert.equal(added.length, 1, "not when it's just cancelled");
  server({ checklist: checklist([waiting], [ana]) });
  const only = dialogs((x) => (checking(x) ? undefined : false));
  await confirmFinal(only.confirm, o);
  assert.equal(button(only.shown[1]), undefined, "nothing to add: no button");
});

test("a check that fails, hangs or lacks something is never taken as all clear", async () => {
  server({ checklist: { body: { error: "Choose a shorter range." }, status: 400 } });
  assert.match((await checkClosing({ ...period, doc: draft([ana]) })).lines[0], /Couldn't check/);
  server({ checklist: checklist([], undefined) });
  assert.match((await checkClosing({ ...period, doc: draft([ana]) })).lines[0], /Couldn't check/, "an older server");
  server({ checklist: checklist([], [ana]) });
  assert.match((await checkClosing(period)).lines[0], /Couldn't check/, "no timesheet to compare with");
  server({ checklist: checklist([waiting], [ana]) }); // the timesheet itself can't be loaded
  const r = await checkClosing({ ...period, id: "t1" });
  assert.match(r.lines.join(" "), /Couldn't check/);
  globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
  assert.match((await checkClosing({ ...period, doc: draft([ana]) }, 20)).lines[0], /Couldn't check/);
});

test("adding the missing hours keeps edits, never adds a shift twice, and uses the timesheet's name for the person", () => {
  const site = { id: "s1", rules: { defaultNetPay: true } } as unknown as Site;
  const mine = { ...ana, end: 960 };
  const doc = draft([mine], { employees: [{ name: "Ana Ruiz", hourlyRate: 20, adjustments: {}, bonuses: [], deductions: [] }] as any });
  const profile = [{ name: "Ben Lee", categoryId: "custom", payBasis: "hourly", hourlyRate: 17, fullDayRate: 0, halfDayRate: 0, isNetPay: true }] as any;
  const out = withClockShifts(doc, [ana, ben], site, profile);
  assert.deepEqual(out.shifts.map((s) => [s.id, s.end]), [["ki_a", 960], ["ki_b", 1020]]);
  assert.deepEqual(Object.keys(out.shifts[1]).sort(), Object.keys(shift("x", "y", "2026-01-01")).sort(), "only what a timesheet's shift has");
  assert.equal(out.employees.find((e) => e.name === "Ben Lee")!.hourlyRate, 17, "with their saved rate");
  assert.equal(withClockShifts(out, [ben], site, profile).shifts.length, 2);
});
