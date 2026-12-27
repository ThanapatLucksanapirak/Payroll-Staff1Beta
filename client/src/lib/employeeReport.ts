// Reports → By employee: one row per person across the chosen timesheets.
// Pure, so the table, its total and its CSV are tested without the page.
import type { Category, TimesheetDoc } from "@shared/schema";
import { employeeKey, round2 } from "@shared/engine";
import { computeTimesheet } from "@shared/payExtras";
import { csvCell } from "@shared/csvSafe";

export interface EmployeeTotal { name: string; sheets: number; fullDays: number; halfDays: number; flagged: number; hours: number; total: number }

/**
 * Finalized timesheets count what was paid; drafts are worked out as they are when opened
 * (today's rates, with tips, holidays, standing items and advances). As in a timesheet's own
 * total, someone who owes money is paid nothing, and that never lowers anyone's other pay.
 * `total` adds up the timesheets' own totals.
 */
export function employeeTotals(docs: TimesheetDoc[], categories: Category[]): { rows: EmployeeTotal[]; total: number } {
  const m = new Map<string, EmployeeTotal>();
  let total = 0;
  for (const d of docs) {
    const r = computeTimesheet(d, categories);
    total = round2(total + r.totals.totalPay);
    for (const e of r.employees) {
      if (e.excluded) continue;
      const k = employeeKey(e.name);
      const row = m.get(k) ?? { name: e.name, sheets: 0, fullDays: 0, halfDays: 0, flagged: 0, hours: 0, total: 0 };
      row.sheets++; row.fullDays += e.fullDays; row.halfDays += e.halfDays; row.flagged += e.flaggedDays; row.hours += e.hoursWorked;
      row.total = round2(row.total + Math.max(0, e.totalPay));
      m.set(k, row);
    }
  }
  return { rows: [...m.values()].sort((a, b) => b.total - a.total), total };
}

export function employeeTotalsCsv(rows: EmployeeTotal[]): string {
  const lines = [["Employee", "Timesheets", "Full days", "Half days", "Flagged days", "Hours", "Total pay"].join(",")];
  for (const r of rows) lines.push([r.name, r.sheets, r.fullDays, r.halfDays, r.flagged, Math.round(r.hours * 100) / 100, r.total.toFixed(2)].map(csvCell).join(","));
  return lines.join("\n");
}
