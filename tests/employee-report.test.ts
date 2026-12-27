// Reports → By employee: finalized timesheets show what was paid, drafts include
// their extras, and the total agrees with the timesheets' own totals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { employeeTotals, employeeTotalsCsv } from "../client/src/lib/employeeReport";
import { round2 } from "../shared/engine";
import { docToMeta, rowToDoc } from "../shared/legacy";
import { computeTimesheet } from "../shared/payExtras";
import { DEFAULT_RULES, type Category, type TimesheetDoc, categorySchema, timesheetDocSchema } from "../shared/schema";

const cook = (hourlyRate: number): Category[] => [categorySchema.parse({ id: "cook", name: "Cook", payBasis: "hourly", hourlyRate })];
/** 9:00 to 17:00: 8 hours. */
const shift = (employee: string, date: string) => ({ id: `${employee}-${date}`, employee, date, start: 540, end: 1020 });
const draft = (p: Record<string, unknown>): TimesheetDoc =>
  timesheetDocSchema.parse({ siteId: "main", rules: DEFAULT_RULES, shifts: [], employees: [], manualEmployees: [], ...p });

/** Finalize and store a timesheet, then load it again: what the server sends to the page. */
function finalized(d: TimesheetDoc, categories: Category[]): TimesheetDoc {
  const doc: TimesheetDoc = { ...d, status: "final" };
  const r = computeTimesheet(doc, categories);
  return rowToDoc({
    wages_json: doc.employees, manual_employees_json: doc.manualEmployees, site_id: doc.siteId, meta_json: docToMeta(doc),
    result_json: { periodStart: r.periodStart, periodEnd: r.periodEnd, employees: r.employees, totals: r.totals },
  }, { defaultSiteId: "main", rules: DEFAULT_RULES });
}
const extras = {
  holidays: [{ id: "h", date: "2026-11-02", name: "Holiday", kind: "flat", multiplier: 1.5, flatBonus: 25 }],
  recurring: [{ sourceId: "r", employee: "Ana Test", kind: "deduction", description: "Uniform", amount: 10 }],
  skippedRecurring: [],
  advances: [{ advanceId: "a", employee: "Ana Test", description: "Advance repayment", scheduled: 20, remaining: 100 }],
  tips: { mode: "total", total: 40, perDay: {}, split: "hours", points: {} },
};
const ownTotals = (docs: TimesheetDoc[], categories: Category[]) => round2(docs.reduce((s, d) => s + computeTimesheet(d, categories).totals.totalPay, 0));

test("a finalized timesheet keeps what was paid after its category's rate changes", () => {
  const closed = finalized(draft({ shifts: [shift("Ana Test", "2026-11-02")], employees: [{ name: "Ana Test", categoryId: "cook" }] }), cook(10));
  const r = employeeTotals([closed], cook(12));
  assert.equal(r.rows[0].total, 80);
  assert.equal(r.rows[0].hours, 8);
  assert.equal(r.total, 80);
  assert.equal(employeeTotalsCsv(r.rows).split("\n")[1], "Ana Test,1,0,1,0,8,80.00");
});

test("tips, holiday pay, standing items and advances count, in drafts and finalized timesheets", () => {
  const d = draft({ shifts: [shift("Ana Test", "2026-11-02")], employees: [{ name: "Ana Test", categoryId: "cook" }], payExtras: extras });
  // 80 base + 25 holiday + 40 tips - 10 uniform - 20 advance
  const open = employeeTotals([d], cook(10));
  assert.equal(open.rows[0].total, 115);
  assert.match(employeeTotalsCsv(open.rows), /,115\.00$/);
  assert.equal(employeeTotals([finalized(d, cook(10))], cook(12)).rows[0].total, 115);
  // A draft follows today's category rate, as it does when opened.
  assert.equal(employeeTotals([d], cook(12)).rows[0].total, 131);
});

test("someone who owes money is paid nothing, and that never lowers other pay or the total", () => {
  const owes = draft({
    shifts: [shift("Ana Test", "2026-11-02"), shift("Bo Test", "2026-11-02")],
    employees: [{ name: "Ana Test", categoryId: "cook", deductions: [{ description: "Till shortage", amount: 130 }] }, { name: "Bo Test", categoryId: "cook" }],
  });
  const next = draft({ shifts: [shift("Ana Test", "2026-11-09")], employees: [{ name: "Ana Test", categoryId: "cook" }] });
  const r = employeeTotals([owes, next], cook(10));
  const by = Object.fromEntries(r.rows.map((x) => [x.name, x.total]));
  assert.deepEqual(by, { "Ana Test": 80, "Bo Test": 80 });
  assert.equal(r.total, 160);
  assert.equal(r.total, ownTotals([owes, next], cook(10)));
});

test("the total agrees with the timesheets' own totals, to the cent", () => {
  const docs = [1, 2, 3].map((i) => {
    const d = draft({
      shifts: [shift("Ana Test", `2026-11-0${i}`), shift("Bo Test", `2026-11-0${i}`), shift("Out Test", `2026-11-0${i}`)],
      employees: [
        { name: "Ana Test", payBasis: "hourly", hourlyRate: 10.0125 }, { name: "Bo Test", categoryId: "cook" },
        { name: "Out Test", categoryId: "cook", excluded: true },
      ],
      manualEmployees: [{ id: "m1", name: "Cy Test", payMode: "lump_sum", lumpSum: 33.33 }],
      payExtras: { ...extras, holidays: [], tips: { ...extras.tips, total: 10.01 } },
    });
    return i === 2 ? finalized(d, cook(10)) : d;
  });
  const r = employeeTotals(docs, cook(12));
  assert.equal(r.total, ownTotals(docs, cook(12)));
  assert.equal(round2(r.rows.reduce((s, x) => s + x.total, 0)), r.total);
  assert.deepEqual(r.rows.map((x) => x.name).sort(), ["Ana Test", "Bo Test", "Cy Test"], "people left out of the pay run stay out");
  assert.ok(r.rows.every((x) => x.sheets === 3));
});
