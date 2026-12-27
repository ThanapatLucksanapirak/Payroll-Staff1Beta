// Before a draft is closed: does it have every hour the time clock has for its dates?
// What must be noticed (punches approved, added or corrected after the draft was made),
// and what must not raise an alarm (edits, deletions, renames, merges, other sources).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type ClockShift, type DraftHours, clockShifts, hoursChecklist, hoursGap } from "../shared/payrollChecklist";
import { type Punch, type PunchType, punchesToShifts } from "../shared/punches";
import type { Shift } from "../shared/schema";
import { localToInstant } from "../shared/dates";

const NY = "America/New_York";
const WEEK = { start: "2026-03-02", end: "2026-03-08" }; // Sunday the 8th: clocks go forward
let n = 0;
/** A punch at a New York time, recorded on the spot unless `over` says otherwise. */
function p(who: string, type: PunchType, date: string, hhmm: string, over: Partial<Punch> = {}): Punch {
  const [h, m] = hhmm.split(":").map(Number);
  const at = localToInstant(date, h * 60 + m, NY);
  return { id: `p${String(++n).padStart(8, "0")}`, siteId: "s", employeeId: `e-${who}`, employeeName: who, type, at, source: "kiosk", deviceId: null, note: "", createdAt: at, editedAt: null, edits: [], ...over };
}
const shiftOf = (who: string, date: string, from: string, to: string, over: Partial<Punch> = {}) => [p(who, "in", date, from, over), p(who, "out", date, to, over)];
/** Change a punch's time later, the way Live does. */
const fix = (x: Punch, date: string, hhmm: string, editedAt: string): Punch => ({ ...x, at: p("x", "in", date, hhmm).at, editedAt, edits: [...x.edits, { editedAt, note: "fixed", before: { type: x.type, at: x.at } }] });
const clock = (punches: Punch[], o: { names?: Record<string, string[]>; excluded?: string[]; now?: Record<string, string> } = {}): ClockShift[] => {
  const { shifts } = punchesToShifts(punches, { timezone: NY, ...WEEK, names: o.now, now: Date.parse("2026-03-20T12:00:00Z") });
  return clockShifts(shifts, punches, { timezone: NY, names: o.names, excluded: new Set(o.excluded) });
};
/** A draft as the hours import makes it from these clock shifts. */
const imported = (shifts: ClockShift[], over: Partial<DraftHours> = {}): DraftHours => ({
  shifts: shifts.map(({ id, employee, date, start, end, breakMinutes, role, source, note }): Shift => ({ id, employee, date, start, end, breakMinutes, role, source, note })),
  employees: [...new Set(shifts.map((s) => s.employee))].map((name) => ({ name, excluded: false })), manualEmployees: [],
  source: "kiosk", periodStart: WEEK.start, periodEnd: WEEK.end, label: "", ...over,
});
const typed = (employee: string, date: string, start: number, end: number, source: Shift["source"] = "manual"): Shift => ({ id: randomUUID(), employee, date, start, end, breakMinutes: 0, role: "", source, note: "" });
const MADE = "2026-03-09T14:00:00Z"; // the draft, on the Monday after
const LATE = "2026-03-10T15:00:00.000Z"; // approved or corrected the next day
const quiet = (gap: ReturnType<typeof hoursGap>, why: string) => assert.deepEqual([gap.missing.map((s) => `${s.employee} ${s.date}`), gap.changed.map((c) => `${c.here.employee} ${c.clock.date}`)], [[], []], why);

/** An ordinary week: Ana and Ben, Ben finishing later each day. */
const week = () => ["2026-03-02", "2026-03-03", "2026-03-04"].flatMap((d) => [...shiftOf("Ana Ruiz", d, "9:00", "17:00"), ...shiftOf("Ben Lee", d, "12:00", "22:00")]);

describe("noticed", () => {
  test("punches approved or added after the draft was made, and who they're for", () => {
    const punches = week();
    const draft = imported(clock(punches));
    quiet(hoursGap(clock(punches), draft, MADE), "nothing new");
    const now = clock([...punches, ...shiftOf("Ana Ruiz", "2026-03-05", "9:00", "17:00", { createdAt: LATE, source: "admin" }), ...shiftOf("Cy Day", "2026-03-03", "10:00", "14:30", { createdAt: LATE, source: "admin" })]);
    const gap = hoursGap(now, draft, MADE);
    assert.deepEqual(gap.missing.map((s) => [s.employee, s.date]), [["Cy Day", "2026-03-03"], ["Ana Ruiz", "2026-03-05"]]);
    const [item] = hoursChecklist(gap);
    assert.equal(item.severity, "fix");
    assert.equal(item.title, "2 time clock shifts aren't in this timesheet");
    assert.equal(item.detail, "Ana Ruiz (8 h), Cy Day (4.5 h). Add them, unless you left them out on purpose.");
    // Once they're in, all clear. Also when the draft is a later copy of the first one.
    quiet(hoursGap(now, imported(now), MADE), "added");
    assert.equal(hoursGap(now, draft, "2026-03-11T09:00:00Z").missing.length, 2, "a copy made afterwards lacks them too");
  });

  test("a missed clock-out filled in later makes its shift missing; the rest of a week drafted halfway too", () => {
    const punches = week();
    const [i, o] = shiftOf("Ana Ruiz", "2026-03-05", "9:00", "17:00");
    const draft = imported(clock([...punches, i]));
    quiet(hoursGap(clock([...punches, i]), draft, MADE), "still open: Live and the punch problems say so, not this");
    const gap = hoursGap(clock([...punches, i, { ...o, createdAt: LATE, source: "admin" }]), draft, MADE);
    assert.deepEqual(gap.missing.map((s) => s.date), ["2026-03-05"]);
    assert.equal(gap.late, true);
    // Drafted on Wednesday afternoon: Ben's Wednesday wasn't finished, nor anyone's Thursday.
    const early = clock(punches).filter((s) => s.date < "2026-03-04" || s.employee === "Ana Ruiz");
    const later = clock([...punches, ...shiftOf("Ana Ruiz", "2026-03-05", "9:00", "17:00")]);
    assert.deepEqual(hoursGap(later, imported(early), "2026-03-04T23:00:00Z").missing.map((s) => `${s.employee} ${s.date}`), ["Ben Lee 2026-03-04", "Ana Ruiz 2026-03-05"]);
  });

  test("a punch corrected after the draft was made: both times are shown", () => {
    const punches = week();
    const draft = imported(clock(punches));
    const out = punches.findIndex((x) => x.employeeName === "Ana Ruiz" && x.type === "out");
    const now = clock(punches.map((x, i) => (i === out ? fix(x, "2026-03-02", "18:30", LATE) : x)));
    for (const made of [MADE, "2026-03-11T09:00:00Z", null]) {
      const gap = hoursGap(now, draft, made);
      assert.deepEqual(gap.missing, []);
      assert.deepEqual(gap.changed.map((c) => [c.here.employee, c.clock.end, c.here.end, c.stale]), [["Ana Ruiz", 1110, 1020, true]], `draft made ${made}`);
    }
    const [item] = hoursChecklist(hoursGap(now, draft, MADE));
    assert.equal(item.title, "1 shift was changed on the time clock");
    assert.equal(item.detail, "Ana Ruiz, Mon, Mar 2: 9:00 AM to 6:30 PM on the clock, 9:00 AM to 5:00 PM here. Check which is right, and fix it on the Shifts tab.");
    assert.equal(item.severity, "fix");
    // The clock-in was moved, or a break was added
    const moved = clock(punches.map((x, i) => (i === out - 1 ? fix(x, "2026-03-02", "8:00", LATE) : x)));
    assert.equal(hoursGap(moved, draft, MADE).changed[0].stale, true);
    const rest = [p("Ana Ruiz", "break_start", "2026-03-02", "12:00", { createdAt: LATE, source: "admin" }), p("Ana Ruiz", "break_end", "2026-03-02", "12:30", { createdAt: LATE, source: "admin" })];
    const gap = hoursGap(clock([...punches, ...rest]), draft, MADE);
    assert.deepEqual(gap.changed.map((c) => [c.clock.breakMinutes, c.here.breakMinutes]), [[30, 0]]);
  });

  test("a clock-in deleted and added again with another time is a change, not extra hours", () => {
    const punches = week();
    const draft = imported(clock(punches));
    const again = clock([p("Ana Ruiz", "in", "2026-03-02", "8:00", { createdAt: LATE, source: "admin" }), ...punches.slice(1)]);
    const gap = hoursGap(again, draft, MADE);
    assert.deepEqual([gap.missing.length, gap.changed.map((c) => [c.clock.start, c.here.start])], [0, [[480, 540]]]);
  });
});

describe("no false alarm", () => {
  test("hours edited in the draft, whenever the clock was corrected before that", () => {
    const punches = week();
    const base = imported(clock(punches));
    for (const over of [{ start: 555 }, { end: 990 }, { breakMinutes: 45 }, { date: "2026-03-06" }, { start: 600, end: 1100, breakMinutes: 10 }]) {
      quiet(hoursGap(clock(punches), { ...base, shifts: base.shifts.map((s, i) => (i ? s : { ...s, ...over })) }, MADE), JSON.stringify(over));
    }
    const fixedFirst = clock(punches.map((x, i) => (i === 1 ? fix(x, "2026-03-02", "18:30", "2026-03-09T10:00:00Z") : x)));
    const draft = imported(fixedFirst);
    quiet(hoursGap(fixedFirst, { ...draft, shifts: draft.shifts.map((s, i) => (i ? s : { ...s, end: 1080 })) }, MADE), "corrected on the clock, imported, then edited here");
  });

  test("a shift deleted from the draft, when the draft shows it was offered; otherwise only something to check", () => {
    const all = clock(week());
    const without = (who: string, date: string) => { const d = imported(all); return { ...d, shifts: d.shifts.filter((s) => !(s.employee === who && s.date === date)) }; };
    quiet(hoursGap(all, without("Ana Ruiz", "2026-03-03"), MADE), "Ben's shift from that evening is in, so Ana's was there to import");
    const ben = without("Ben Lee", "2026-03-03");
    quiet(hoursGap(all, ben, MADE), "made from the clock for the week, days after that shift");
    // Nobody finished later that day, and nothing shows the import offered it: something to check, not to fix.
    const unsure: [string, DraftHours, string | null][] = [
      ["not known when it was made", ben, null], ["a copy", { ...ben, label: "Week (copy)" }, MADE], ["made from something else", { ...ben, source: "csv" }, MADE],
      ["made minutes after that shift", ben, "2026-03-04T05:00:00Z"], ["made for other dates", { ...ben, periodEnd: "2026-03-02" }, MADE],
      ["its dates were stretched, and nothing that late was imported", { ...ben, shifts: ben.shifts.filter((s) => s.date < "2026-03-03") }, MADE],
    ];
    for (const [why, draft, made] of unsure) {
      const gap = hoursGap(why.startsWith("its dates") ? all.filter((s) => s.date < "2026-03-04" && s.employee === "Ben Lee") : all, draft, made);
      assert.deepEqual(gap.missing.map((s) => `${s.employee} ${s.date}`), ["Ben Lee 2026-03-03"], why);
      if (!why.startsWith("its dates")) assert.equal(hoursChecklist(gap)[0].severity, "review", why);
    }
    // One that came late could have come after the import, however old the shift is.
    const lateOne = clock([...week(), ...shiftOf("Cy Day", "2026-03-03", "14:00", "23:00", { createdAt: "2026-03-06T12:00:00.000Z" })]);
    assert.equal(hoursGap(lateOne, imported(all), MADE).missing.length, 1);
    // Nor one whose clock-in was corrected from just after midnight: it was on the next day when that was imported.
    const [i, o] = [p("Cy Day", "in", "2026-03-05", "0:10"), p("Cy Day", "out", "2026-03-05", "6:00")];
    const moved = clock([...week(), fix(i, "2026-03-04", "23:50", LATE), o]);
    assert.deepEqual(hoursGap(moved, imported(moved.filter((s) => s.employee !== "Cy Day")), MADE).missing.map((s) => s.date), ["2026-03-04"]);
    // Mis-taps of a minute or two aren't hours
    quiet(hoursGap(clock([...week(), ...shiftOf("Ana Ruiz", "2026-03-06", "9:00", "9:03")]), imported(all), MADE), "3 minutes");
  });

  test("renamed people, on the staff list or in the draft, and merged names", () => {
    const punches = week();
    const draft = imported(clock(punches));
    const o = { now: { "e-Ana Ruiz": "Ana Lopez" }, names: { "e-Ana Ruiz": ["Ana Lopez", "Ana Ruiz"] } };
    quiet(hoursGap(clock(punches, o), draft, MADE), "the draft still has the old name");
    const more = [...punches, ...shiftOf("Ana Ruiz", "2026-03-05", "9:00", "17:00", { createdAt: LATE })];
    quiet(hoursGap(clock(more, o), { ...draft, shifts: [...draft.shifts, typed("Ana Ruiz", "2026-03-05", 540, 1020)] }, MADE), "typed under the old name");
    // Renamed here by hand: new hours go to the name the draft uses, so nobody is paid as two people.
    const mine = { ...draft, shifts: draft.shifts.map((s) => ({ ...s, employee: s.employee === "Ana Ruiz" ? "Annie R" : s.employee })), employees: [{ name: "Annie R" }, { name: "Ben Lee" }] as any };
    quiet(hoursGap(clock(punches), mine, MADE), "matched by the clock's id");
    assert.deepEqual(hoursGap(clock(more), mine, MADE).missing.map((s) => s.employee), ["Annie R"]);
  });

  test("shifts merged, split, rounded or typed by hand", () => {
    const split = [...week(), ...shiftOf("Ana Ruiz", "2026-03-05", "9:00", "13:00"), ...shiftOf("Ana Ruiz", "2026-03-05", "14:00", "18:00")];
    const all = clock(split);
    const [a, b] = all.filter((s) => s.date === "2026-03-05");
    const draft = imported(all);
    const rest = draft.shifts.filter((s) => s.date !== "2026-03-05");
    quiet(hoursGap(all, { ...draft, shifts: [...rest, { ...a, end: b.end, breakMinutes: 60 }] }, MADE), "two joined into one");
    const day = all.find((s) => s.employee === "Ana Ruiz" && s.date === "2026-03-02")!;
    quiet(hoursGap(all, { ...draft, shifts: [...draft.shifts.filter((s) => s.id !== day.id), { ...day, end: 720 }, typed("Ana Ruiz", "2026-03-02", 780, 1020)] }, MADE), "one split in two");
    const late = clock([...split, ...shiftOf("Cy Day", "2026-03-06", "8:52", "17:08", { createdAt: LATE })]);
    quiet(hoursGap(late, { ...draft, shifts: [...draft.shifts, typed("cy  day", "2026-03-06", 540, 1020)] }, MADE), "typed as 9 to 5 before the punches were approved");
    assert.equal(hoursGap(late, { ...draft, shifts: [...draft.shifts, typed("Cy Day", "2026-03-06", 1080, 1320)] }, MADE).missing.length, 1, "other hours that day don't stand in for it");
    assert.equal(hoursGap(late, { ...draft, shifts: [...draft.shifts, typed("Cy Day", "2026-03-06", 990, 1320)] }, MADE).missing.length, 1, "nor do hours that overlap it a little");
  });

  test("drafts from Square, a CSV or typing: the same hours are fine, people who aren't in it are something to check", () => {
    const all = clock(week());
    for (const source of ["square", "csv", "manual"] as const) {
      const draft = { shifts: all.map((s) => typed(s.employee, s.date, s.start + 4, s.end - 6, source)), employees: [], manualEmployees: [] };
      quiet(hoursGap(all, draft, MADE), source);
      const gap = hoursGap(all, { ...draft, shifts: draft.shifts.filter((s) => s.employee !== "Ben Lee") }, MADE);
      const [item] = hoursChecklist(gap);
      assert.deepEqual([item.severity, item.names, item.count], ["review", ["Ben Lee"], 3], source);
    }
  });

  test("people left out of pay, or paid a typed amount", () => {
    const punches = [...week(), ...shiftOf("Olive Owner", "2026-03-06", "9:00", "17:00", { createdAt: LATE })];
    const draft = imported(clock(week()));
    assert.equal(hoursGap(clock(punches), draft, MADE).missing.length, 1);
    quiet(hoursGap(clock(punches, { excluded: ["olive owner"] }), draft, MADE), "left out in the saved rates");
    quiet(hoursGap(clock(punches), { ...draft, employees: [...draft.employees, { name: "Olive Owner", excluded: true }] }, MADE), "left out in this draft");
    assert.equal(hoursGap(clock(punches, { excluded: ["olive owner"] }), { ...draft, employees: [...draft.employees, { name: "Olive Owner", excluded: false }] }, MADE).missing.length, 1, "this draft pays them");
    quiet(hoursGap(clock(punches), { ...draft, manualEmployees: [{ name: "Olive Owner" }] }, MADE), "paid a typed amount");
  });

  test("shifts past midnight, at the period's edges and over a clock change", () => {
    const punches = [
      ...week(), p("Nia Night", "in", "2026-03-01", "22:00"), p("Nia Night", "out", "2026-03-02", "6:00"), // last period's
      p("Nia Night", "in", "2026-03-08", "1:00"), p("Nia Night", "out", "2026-03-08", "9:00"), // 7 h: the hour from 2 to 3 is skipped
      p("Nia Night", "in", "2026-03-08", "22:00"), p("Nia Night", "out", "2026-03-09", "6:00"), // this period's, ends in the next
    ];
    const all = clock(punches);
    assert.deepEqual(all.filter((s) => s.employee === "Nia Night").map((s) => [s.date, s.start, s.end]), [["2026-03-08", 60, 480], ["2026-03-08", 1320, 1800]]);
    quiet(hoursGap(all, imported(all), MADE), "imported as they are");
    const gap = hoursGap(all, imported(clock(week())), MADE);
    assert.deepEqual(gap.missing.map((s) => [s.employee, s.date]), [["Nia Night", "2026-03-08"], ["Nia Night", "2026-03-08"]], "only the two that start in it");
    // The overnight one typed on the day it ended
    const typedIt = { ...imported(clock(week())), shifts: [...imported(clock(week())).shifts, typed("Nia Night", "2026-03-08", 60, 480), typed("Nia Night", "2026-03-09", 0, 360)] };
    quiet(hoursGap(all, typedIt, MADE), "6 of its 8 hours");
  });
});

describe("payroll split into two timesheets", () => {
  const all = clock(week());
  const [ana, ben] = ["Ana Ruiz", "Ben Lee"].map((who) => all.filter((s) => s.employee === who));
  const sheet = (shifts: (Shift & { cancelled?: boolean })[], final = false) => ({ id: "floor", label: "Floor", final, shifts });

  test("the other half is named, never offered to add; without another timesheet it is", () => {
    const kitchen = imported(ana);
    assert.equal(hoursGap(all, kitchen, null).missing.length > 0, true);
    const gap = hoursGap(all, kitchen, null, [sheet(ben)]);
    quiet(gap, "in the floor's");
    const items = hoursChecklist(gap);
    assert.deepEqual(items.map((i) => [i.id, i.tab, i.href]), [["other-timesheet", undefined, null]]);
    assert.match(items[0].title, /^\d time clock shifts are in another open timesheet$/);
    assert.match(items[0].detail, /^Ben Lee in “Floor”\./);
    // Only what that one really has.
    const some = hoursGap(all, kitchen, null, [sheet(ben.slice(0, 1))]);
    assert.ok(some.missing.length > 0 && some.missing.every((s) => s.id !== ben[0].id));
  });

  test("a shift already on a closed timesheet is a warning, unless the person isn't paid here", () => {
    const gap = hoursGap([], imported([...ana, ben[0]]), MADE, [sheet(ben, true)]);
    assert.deepEqual(gap.paid.map((x) => x.here.id), [ben[0].id]);
    const [item] = hoursChecklist(gap);
    assert.deepEqual([item.id, item.severity, item.tab, item.title], ["paid-twice", "fix", "shifts", "1 shift looks already paid on a closed timesheet"]);
    assert.match(item.detail, /Ben Lee, Mon, Mar 2 on “Floor”\. Compare the two\. If it's the same shift, remove it here, or it's paid twice\./);
    assert.deepEqual(hoursGap([], imported([ben[0]], { employees: [{ name: "Ben Lee", excluded: true }] }), MADE, [sheet(ben, true)]).paid, []);
    assert.deepEqual(hoursGap([], imported([ben[0]]), MADE, [sheet(ben)]).paid, [], "only once it's closed: the second one to close says it");
  });
});

describe("the same shift is told by person, day and times, not by any id", () => {
  const all = clock(week());
  const ben = all.filter((s) => s.employee === "Ben Lee"), ana = all.filter((s) => s.employee === "Ana Ruiz");
  const sheet = (shifts: (Shift & { cancelled?: boolean })[], final = false) => ({ id: "floor", label: "Floor", final, shifts });

  test("typed in by hand on the other timesheet: not offered here, and a warning once both have it", () => {
    const hand = ben.map((s) => typed("Ben Lee", s.date, s.start + 5, s.end - 10));
    assert.deepEqual(hoursGap(all, imported(ana), null, [sheet(hand)]).elsewhere.map((x) => x.clock.id), ben.map((s) => s.id));
    quiet(hoursGap(all, imported(ana), null, [sheet(hand, true)]), "paid there");
    const gap = hoursGap(all, imported([...ana, ben[0]]), null, [sheet(hand, true)]);
    assert.deepEqual(gap.paid.map((x) => x.here.id), [ben[0].id]);
    assert.match(hoursChecklist(gap)[0].detail, /on “Floor” \(12:05 PM to 9:50 PM there\)/);
    // A short bit typed there isn't his whole shift.
    assert.equal(hoursGap(all, imported(ana), null, [sheet([typed("Ben Lee", ben[0].date, ben[0].start, ben[0].start + 60)])]).missing.length, 3);
  });

  test("other shifts that share an id are never called paid: numbered CSV rows, and a copy moved to other dates", () => {
    const row = (id: string, employee: string, date: string, start = 540): Shift => ({ ...typed(employee, date, start, start + 240, "csv"), id });
    const now = { ...imported([]), source: "csv", shifts: [row("1", "Ana Ruiz", "2026-03-09"), row("2", "Ben Lee", "2026-03-10"), row("3", "Ana Ruiz", "2026-03-04", 1080)] };
    assert.deepEqual(hoursGap([], now, null, [sheet([row("1", "Ana Ruiz", "2026-03-02"), row("2", "Ana Ruiz", "2026-03-10"), row("3", "Ana Ruiz", "2026-03-04")], true)]).paid, []);
    const lastWeek = ben.map((s) => ({ ...s, date: s.date.replace("2026-03-0", "2026-02-2") }));
    assert.deepEqual(hoursGap([], imported(ben), null, [sheet(lastWeek, true)]).paid, []);
    // One whose name and times were changed there still is, also when it moved past midnight.
    assert.equal(hoursGap([], imported([ben[0]]), null, [sheet([{ ...ben[0], employee: "Benjamin", date: "2026-03-01", start: 1430, end: 1500 }], true)]).paid.length, 1);
  });

  test("a day cancelled on a closed timesheet isn't paid, and wasn't forgotten either", () => {
    const off = ben.map((s) => ({ ...s, cancelled: true }));
    assert.deepEqual(hoursGap(all, imported([...ana, ...ben]), null, [sheet(off, true)]).paid, []);
    quiet(hoursGap(all, imported(ana), null, [sheet(off, true)]), "cancelled on purpose");
  });
});

describe("more that must be noticed", () => {
  test("a break start turned into a clock-out after the draft was made", () => {
    const punches = week();
    const i = p("Ana Ruiz", "in", "2026-03-03", "18:00"), b = p("Ana Ruiz", "break_start", "2026-03-03", "21:00");
    const draft = imported(clock([...punches, i, b]));
    const out: Punch = { ...b, type: "out", editedAt: LATE, edits: [{ editedAt: LATE, note: "fixed", before: { type: "break_start", at: b.at } }] };
    const gap = hoursGap(clock([...punches, i, out]), draft, MADE);
    assert.deepEqual(gap.missing.map((s) => [s.employee, s.end - s.start]), [["Ana Ruiz", 180]]);
    assert.equal(gap.late, true);
    // Only its time corrected: it was there to import all along.
    const moved: Punch = { ...p("Ben Lee", "out", "2026-03-03", "21:00"), id: "x" };
    assert.equal(clock([p("Ben Lee", "in", "2026-03-03", "9:00"), { ...moved, editedAt: LATE, edits: [{ editedAt: LATE, note: "", before: { type: "out", at: moved.at } }] }])[0].doneAt, moved.createdAt);
  });

  test("late hours of someone who has clock hours and a typed amount; not of someone with only the amount", () => {
    const punches = week();
    const draft = imported(clock(punches), { manualEmployees: [{ name: "Ana Ruiz" }, { name: "Cy Day" }] });
    const now = clock([...punches, ...["Ana Ruiz", "Cy Day"].flatMap((who) => shiftOf(who, "2026-03-05", "9:00", "17:00", { createdAt: LATE, source: "admin" }))]);
    assert.deepEqual(hoursGap(now, draft, MADE).missing.map((s) => s.employee), ["Ana Ruiz"]);
  });
});

// ── The whole way, on a real server ───────────────────────────────────────────
describe("server", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-clock-hours-"));
  let base = "", owner = "", siteId = "", token = "", hana = "", server: Server;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = { Cookie: owner }) => {
    const res = await fetch(base + url, { method, headers: { "X-Requested-With": "payroll", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await res.text();
    let json: any = null;
    try { json = t ? JSON.parse(t) : null; } catch { json = t; }
    return { status: res.status, body: json, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
  };
  const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.equal(r.status, 200, `${a[0]} ${a[1]}: ${JSON.stringify(r.body)}`); return r.body; };
  const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const range = () => `start=${ago(24 * 6).slice(0, 10)}&end=${ago(0).slice(0, 10)}`;
  const clockNow = async () => (await ok("GET", `/api/sites/${siteId}/timeclock/checklist?${range()}`)).clock as ClockShift[];
  const late = async (type: PunchType, h: number) => ok("POST", "/api/kiosk/punch", { id: randomUUID(), type, pin: "8642", employeeId: hana, at: ago(h), name: "Hana Quiet" }, { "X-Kiosk-Token": token });
  const makeDraft = async (shifts: unknown[]) => (await ok("POST", "/api/timesheets", { doc: {
    siteId, label: "Week", filename: "Time clock", source: "kiosk", status: "draft", notes: "", periodStart: ago(24 * 6).slice(0, 10), periodEnd: ago(0).slice(0, 10), rules: (await ok("GET", "/api/bootstrap")).sites[0].rules,
    shifts, employees: [], manualEmployees: [],
  } })).id as string;
  const gapOf = async (id: string) => {
    const t = await ok("GET", `/api/timesheets/${id}`), c = await ok("GET", `/api/sites/${siteId}/timeclock/checklist?${range()}`);
    return hoursGap(c.clock ?? [], t.doc, t.createdAt, c.sheets.filter((x: any) => x.id !== id));
  };

  before(async () => {
    process.env.DATA_DIR = dir;
    process.env.BACKUPS = "off";
    for (const k of ["SETUP_CODE", "SUPABASE_URL", "KIOSK_HOST", "APP_PASSWORD"]) delete process.env[k];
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
    owner = (await call("POST", "/api/auth/setup", { username: "owner", password: "correct horse", setupCode: (await import("../server/auth")).getSetupCode() }, {})).cookie;
    siteId = (await ok("GET", "/api/bootstrap")).sites[0].id;
    await ok("PUT", `/api/sites/${siteId}`, { timeSource: "kiosk", rules: { timezone: "UTC" } });
    hana = (await ok("POST", `/api/sites/${siteId}/employees`, { name: "Hana Quiet", pin: "8642" })).id;
    const ana = (await ok("POST", `/api/sites/${siteId}/employees`, { name: "Ana Ruiz", pin: "1357" })).id;
    for (const [type, h] of [["in", 80], ["out", 72]] as const) await ok("POST", `/api/sites/${siteId}/punches`, { employeeId: ana, type, at: ago(h), note: "x" });
    const d = await ok("POST", `/api/sites/${siteId}/kiosk-devices`, { name: "Door" });
    token = d.token;
    await ok("PUT", `/api/sites/${siteId}/kiosk-devices/${d.device.id}/options`, { photo: false });
  });
  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    (await import("../server/db")).closeDatabase();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the database file open a moment longer */ }
  });

  test("held punches approved after the draft was made: the warning moves from waiting to missing, until they're in", async () => {
    const shifts = async () => (await ok("GET", `/api/sites/${siteId}/punches/shifts?${range()}`)).shifts;
    const id = await makeDraft(await shifts());
    await late("in", 34);
    await late("out", 26);
    const lines = async () => (await ok("GET", `/api/sites/${siteId}/timeclock/checklist?${range()}`)).items.map((i: any) => i.id);
    assert.ok((await lines()).includes("waiting"));
    quiet(await gapOf(id), "not hours yet");
    for (const r of (await ok("GET", `/api/sites/${siteId}/fix-requests`)).sort((a: any, b: any) => a.at.localeCompare(b.at))) await ok("POST", `/api/sites/${siteId}/fix-requests/${r.id}/approve`, {});
    assert.ok(!(await lines()).includes("waiting"));
    const gap = await gapOf(id);
    assert.deepEqual(gap.missing.map((s) => [s.employee, s.end - s.start]), [["Hana Quiet", 480]]);
    assert.equal(gap.late, true);
    // The shifts offered are exactly the ones the hours import would bring
    const fresh = (await shifts()).find((s: any) => s.employee === "Hana Quiet");
    assert.deepEqual([gap.missing[0].id, gap.missing[0].start, gap.missing[0].end], [fresh.id, fresh.start, fresh.end]);
    // Paid on another finalized timesheet: not this draft's to add
    const other = await makeDraft([fresh]);
    const open = await gapOf(id);
    quiet(open, "in another open timesheet: not to be added here too");
    assert.deepEqual(open.elsewhere.map((x) => [x.clock.employee, x.sheet.id]), [["Hana Quiet", other]]);
    // Someone added it here all the same, then closed the other one.
    const both = await makeDraft([fresh]);
    assert.deepEqual((await gapOf(both)).paid, [], "nothing paid yet");
    await ok("PATCH", `/api/timesheets/${other}`, { status: "final" });
    quiet(await gapOf(id), "already paid");
    assert.deepEqual((await gapOf(id)).elsewhere, []);
    assert.deepEqual((await gapOf(both)).paid.map((x) => [x.here.id, x.sheet.id]), [[fresh.id, other]]);
    assert.deepEqual((await gapOf(other)).paid, [], "never itself");
    // The day cancelled there: not paid. And someone left out of pay there isn't on it at all.
    const sheetsNow = async () => (await ok("GET", `/api/sites/${siteId}/timeclock/checklist?${range()}`)).sheets.find((x: any) => x.id === both).shifts;
    assert.deepEqual((await sheetsNow()).map((s: any) => [s.id, s.employee, s.cancelled]), [[fresh.id, "Hana Quiet", undefined]]);
    const hanas = { name: "Hana Quiet", categoryId: "custom", payBasis: "hourly", hourlyRate: 20 };
    const change = async (e: object) => { const t = await ok("GET", `/api/timesheets/${both}`); await ok("PUT", `/api/timesheets/${both}`, { doc: { ...t.doc, employees: [{ ...hanas, ...e }] }, baseUpdatedAt: t.updatedAt, sawPay: true }); };
    await change({ adjustments: { [fresh.date]: { cancelled: true } } });
    assert.deepEqual((await sheetsNow()).map((s: any) => s.cancelled), [true]);
    await change({ excluded: true });
    assert.deepEqual(await sheetsNow(), []);
    // In the Trash it counts for nothing.
    await ok("DELETE", `/api/timesheets/${both}`);
    assert.ok(!(await ok("GET", `/api/sites/${siteId}/timeclock/checklist?${range()}`)).sheets.some((x: any) => x.id === both));
    assert.ok(!(await clockNow()).some((s) => s.id === fresh.id));
  });

  test("a paid shift moved past the end of its period is still known as paid", async () => {
    const cy = (await ok("POST", `/api/sites/${siteId}/employees`, { name: "Cy Day", pin: "2468" })).id;
    const day = (n: number) => ago(24 * n).slice(0, 10);
    const ins = await ok("POST", `/api/sites/${siteId}/punches`, { employeeId: cy, type: "in", at: `${day(4)}T23:50:00.000Z`, note: "x" });
    await ok("POST", `/api/sites/${siteId}/punches`, { employeeId: cy, type: "out", at: `${day(3)}T06:00:00.000Z`, note: "x" });
    const of = async (from: string, to: string) => { const r = await ok("GET", `/api/sites/${siteId}/timeclock/checklist?start=${from}&end=${to}`); return { clock: r.clock.filter((s: any) => s.employeeId === cy).length, sheets: r.sheets }; };
    const shift = (await ok("GET", `/api/sites/${siteId}/punches/shifts?start=${day(5)}&end=${day(4)}`)).shifts.find((s: any) => s.employee === "Cy Day");
    const id = await makeDraft([shift]);
    await ok("PATCH", `/api/timesheets/${id}`, { status: "final" });
    await ok("PATCH", `/api/punches/${(ins.punch ?? ins).id}`, { at: `${day(3)}T00:10:00.000Z`, note: "fixed" });
    const next = await of(day(3), day(2));
    assert.equal(next.clock, 0);
    assert.ok(next.sheets.some((x: any) => x.id === id && x.final && x.shifts.some((s: any) => s.id === shift.id)));
  });

  test("a renamed person's names, someone left out of pay, and a location on Square", async () => {
    await ok("PUT", `/api/sites/${siteId}/employees/${hana}`, { name: "Hana Louder", samePerson: true });
    for (const [type, h] of [["in", 20], ["out", 14]] as const) await ok("POST", `/api/sites/${siteId}/punches`, { employeeId: hana, type, at: ago(h), note: "x" });
    const mine = (await clockNow()).filter((s) => s.employeeId === hana);
    assert.deepEqual([mine.length, mine[0].employee, mine[0].names], [1, "Hana Louder", ["Hana Louder", "Hana Quiet"]]);
    assert.equal(mine[0].excluded, undefined);
    await ok("PUT", `/api/sites/${siteId}/wages`, [{ name: "Hana Louder", excluded: true }]);
    assert.equal((await clockNow()).find((s) => s.employeeId === hana)!.excluded, true);
    await ok("PUT", `/api/sites/${siteId}`, { timeSource: "square" });
    assert.equal(await clockNow(), undefined);
  });
});
