// "Import more" never adds a shift that is already on the timesheet, so it can't be paid twice.
import test from "node:test";
import assert from "node:assert/strict";
import type { Shift } from "../shared/schema";
import { overlapsInMerge, renameOnSheet, shiftsToAdd } from "../client/src/components/workspace/ShiftsTab";

const shift = (id: string, employee: string, start: number, end: number, x: Partial<Shift> = {}): Shift => ({ id, employee, date: "2026-01-05", start, end, breakMinutes: 0, role: "", source: "kiosk", note: "", ...x }) as Shift;
const ids = (xs: Shift[]) => xs.map((s) => s.id);

for (const [where, a, b] of [["the time clock", "ki_1", "ki_2"], ["Square", "sq_1", "sq_2"]] as const) {
  test(`${where}: a shift edited here, or corrected there, isn't added again and is named`, () => {
    const r = shiftsToAdd([shift(a, "Ana Ruiz", 540, 1000)], [shift(a, "Ana Ruiz", 540, 1020), shift(b, "Ben Lee", 600, 900)]);
    assert.deepEqual([ids(r.fresh), ids(r.changed)], [[b], [a]]);
  });
  test(`${where}: the same shift under a new name isn't added again`, () => {
    const r = shiftsToAdd([shift(a, "Ana Ruiz", 540, 1020)], [shift(a, "Ana R Ruiz", 540, 1020)]);
    assert.deepEqual([ids(r.fresh), ids(r.changed)], [[], []]);
  });
}
test("a CSV's row numbers aren't lasting ids: only the same person and times count as already here", () => {
  const r = shiftsToAdd([shift("s1", "Ana Ruiz", 540, 1020)], [shift("s1", "Ben Lee", 600, 900), shift("s2", "Ana Ruiz", 540, 1020)]);
  assert.deepEqual([ids(r.fresh), ids(r.changed)], [["s1"], []]);
});

test("merging two people keeps every shift but the ones both have, and names overlaps that would pay twice", () => {
  const s = (id: string, employee: string, date: string, start: number, end: number): any => ({ id, employee, date, start, end, breakMinutes: 0, role: "", source: "manual", note: "" });
  const shifts = [
    s("a", "Kara Lund", "2026-03-02", 540, 780), s("b", "Kara Lund", "2026-03-03", 540, 1020), s("c", "Kara Lund", "2026-03-04", 1200, 1560),
    s("same", "Kara Holm", "2026-03-02", 540, 780), s("evening", "Kara Holm", "2026-03-02", 1020, 1320), s("near", "Kara Holm", "2026-03-03", 542, 1020), s("night", "Kara Holm", "2026-03-05", 60, 300),
  ];
  const doc: any = { siteId: "s", shifts, employees: [], manualEmployees: [] };
  const out = renameOnSheet(doc, "Kara Holm", "Kara Lund");
  assert.deepEqual(out.shifts.map((x) => x.id), ["a", "b", "c", "evening", "near", "night"], "a second shift that day isn't lost");
  assert.ok(out.shifts.every((x) => x.employee === "Kara Lund"));
  assert.deepEqual(overlapsInMerge(shifts, "Kara Holm", "kara lund").map((x) => x.id), ["near", "night"]);
  assert.deepEqual(overlapsInMerge(shifts, "Kara Holm", "Nobody"), []);
});
