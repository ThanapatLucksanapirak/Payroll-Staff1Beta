// Proves that pay results do not change. Invented timesheets (tests/pay-safety-cases.ts)
// are calculated and compared with the results the live version (77ed7a4) gave,
// saved in tests/fixtures/pay-safety.
//
// If this fails, somebody's pay changed. Only when that was the plan, save the new
// results with tests/pay-safety-update.ts and check the difference line by line.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { computeTimesheet } from "../shared/payExtras";
import { type PayCase, type SavedRow, TWO_RESTAURANTS, features, figures, load, lockedCases, openLater, save, toLine, zeroWeeklyLimitCases } from "./pay-safety-cases";

const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/pay-safety/${name}`, import.meta.url), "utf8");
const saved = (name: string) => new Map(fixture(name).split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => [l.split(" | ")[0], l]));
const finals = JSON.parse(fixture("finals.json")) as SavedRow[];
const SHOW = 10;

/** What changed in one case, in words, or null when nothing did. */
function change(c: PayCase, before: string | undefined): string | null {
  const now = toLine(c);
  if (now === before) return null;
  const title = `${c.id} (${features(c, computeTimesheet(c.doc, c.categories)).join(", ")})`;
  if (!before) return `${title}\n    has no saved result`;
  const split = (line: string) => new Map(line.split(" | ").slice(2).map((x) => { const i = x.lastIndexOf(": "); return [x.slice(0, i), x.slice(i + 2)]; }));
  const was = split(before), is = split(now);
  const lines = [...new Set([...was.keys(), ...is.keys()])].filter((k) => was.get(k) !== is.get(k)).map((k) => `    ${k}: ${was.get(k) ?? "not there"} before, ${is.get(k) ?? "not there"} now`);
  if (!lines.length) lines.push(`    Same totals (${was.get("Total pay")}), but a detail changed: a day, a rate, a note, a warning or the order.`);
  return [title, ...lines].join("\n");
}

function compare(cases: PayCase[], file: string) {
  const before = saved(file);
  assert.deepEqual([...before.keys()].filter((id) => !cases.some((c) => c.id === id)), [], `${file} has results for cases that no longer exist`);
  const changed = cases.map((c) => change(c, before.get(c.id))).filter((x) => x !== null);
  if (changed.length) {
    const more = changed.length > SHOW ? `\n  …and ${changed.length - SHOW} more` : "";
    assert.fail(`Pay changed in ${changed.length} of ${cases.length} cases (${file}):\n\n  ${changed.slice(0, SHOW).join("\n\n  ")}${more}\n`);
  }
}

test("pay is the same as in the live version", () => compare([...lockedCases(), ...finals.map(openLater)], "locked.txt"));

// The live version treats 0 as "every hour is overtime". When the change to "no weekly
// limit" is merged this fails once; then save these results again:
//   node --import tsx tests/pay-safety-update.ts zero-weekly-limit
test("pay with a weekly overtime limit of 0 (its meaning is being changed on purpose)", () => compare(zeroWeeklyLimitCases(), "zero-weekly-limit.txt"));

test("a finalized timesheet shows exactly what was paid, whatever happens to rates later", () => {
  assert.ok(finals.length >= 10);
  for (const row of finals) {
    const c = openLater(row);
    const shown = JSON.parse(JSON.stringify(computeTimesheet(c.doc, c.categories)));
    assert.deepEqual(shown.totals, row.result_json.totals, `${row.id}: totals`);
    assert.deepEqual(shown.employees, row.result_json.employees, `${row.id}: people`);
  }
  // The check above means something only if recalculating would give another answer.
  const differs = finals.filter((row) => { const c = openLater(row); return computeTimesheet({ ...c.doc, status: "draft" }, c.categories).totals.totalPay !== row.result_json.totals.totalPay; });
  assert.ok(differs.length >= 5, `only ${differs.length} finals would be recalculated differently`);
});

test("saving and loading a timesheet does not change its pay", () => {
  // Compares the figures, not the whole result: a bonus date typed as 3/4/2026 is saved as 2026-03-04.
  const pay = (doc: PayCase["doc"], c: PayCase) => figures(computeTimesheet(doc, c.categories)).join();
  assert.deepEqual(lockedCases().filter((c) => pay(load(save(c, "draft", null)), c) !== pay(c.doc, c)).map((c) => c.id), []);
});

test("the computer's time zone makes no difference", () => {
  const before = process.env.TZ;
  try {
    const lines = ["UTC", "Pacific/Kiritimati", "America/Los_Angeles"].map((tz) => {
      process.env.TZ = tz;
      return { offset: new Date(2026, 5, 15).getTimezoneOffset(), text: lockedCases().filter((_, i) => i % 5 === 0).map(toLine).join("\n") };
    });
    assert.deepEqual(lines.map((l) => l.offset), [0, -840, 420], "the time zone really was changed");
    assert.equal(new Set(lines.map((l) => l.text)).size, 1);
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

test("the cases cover everything that affects pay", () => {
  const cases = [...lockedCases(), ...finals.map(openLater)];
  const count = new Map<string, number>();
  for (const c of cases) for (const f of features(c, computeTimesheet(c.doc, c.categories))) count.set(f, (count.get(f) ?? 0) + 1);
  const wanted = [
    "day rate", "hourly", "weekly overtime", "daily overtime", "rate history", "bonuses", "deductions", "owes more than pay", "cash split", "tips", "holidays", "advances", "standing items",
    "manual employees", "overnight shifts", "breaks", "rounding", "cancelled day", "docked pay", "split shifts", "final",
  ];
  assert.deepEqual(wanted.filter((f) => (count.get(f) ?? 0) < (f === "final" ? 10 : 25)), [], `cases per feature: ${JSON.stringify(Object.fromEntries(count))}`);
  assert.ok(cases.every((c) => !(c.doc.rules.overtimeEnabled && c.doc.rules.overtimeWeeklyHours === 0)), "a weekly limit of 0 belongs in the separate list");
});

test("two restaurants, one person at both: today each restaurant counts only its own hours", () => {
  const { shared, harbor, uptown } = TWO_RESTAURANTS;
  const dana = [harbor, uptown].map((r) => computeTimesheet(r.doc, []).employees.find((e) => e.name === shared.name)!);
  assert.deepEqual(dana.map((e) => e.hoursWorked), [shared.hours.harbor, shared.hours.uptown]);
  assert.ok(shared.hours.harbor + shared.hours.uptown > 40, "over 40 hours together");
  assert.deepEqual(dana.map((e) => e.overtimeHours), [0, 0]);
  assert.deepEqual(dana.map((e) => e.totalPay), [540, 516]);
});
