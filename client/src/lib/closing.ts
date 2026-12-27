// Closing payroll ("Mark as final"), the same from the list, the toolbar and Details.
import { type ReactNode, createElement } from "react";
import { type ChecklistItem, type ClockShift, type OtherSheet, hoursChecklist, hoursGap } from "@shared/payrollChecklist";
import type { EmployeeConfig, Shift, Site, TimesheetDoc } from "@shared/schema";
import { AlertDialogCancel } from "@/components/ui/alert-dialog";
import { api } from "./api";
import { finalizeDescription, syncEmployees } from "./doc";
import { type ChecklistData, tcKeys } from "./timeclock";

type Confirm = (o: { title: string; description?: ReactNode; confirmLabel?: string }) => Promise<boolean>;
export const NOT_CHECKED = "Couldn't check the time clock. Before you close payroll, look on Live for punches still waiting, and check that no hours are missing.";
const CHECK_MS = 8_000;

/** The checklist's answer, with the time clock's finished shifts (not for locations on Square) and the timesheets around these dates. */
export type ClosingData = ChecklistData & { clock?: ClockShift[]; sheets?: OtherSheet[] };
/** What means hours aren't in yet. The rest of the checklist (approvals, rates) is for before. */
const NOT_IN_YET = ["waiting", "working", "punch-problems"];

export interface Closing {
  siteId: string;
  start?: string | null;
  end?: string | null;
  /** The timesheet as it is on screen, and when it was made. Without it, the saved one is checked. */
  doc?: TimesheetDoc;
  createdAt?: string | null;
  /** Which timesheet it is: tells it apart from the others for these dates. */
  id?: string;
}
/** What to say before closing, in words, and the time clock's shifts the timesheet lacks. */
export interface ClosingCheck { lines: string[]; missing: ClockShift[] }

const inWords = (i: ChecklistItem) => `${i.title}. ${i.detail}`;

/** Punches still waiting for a manager or missing in this period, shifts another timesheet has or has paid, and hours the time clock has and the timesheet lacks. Says so when it can't tell. */
export async function checkClosing(o: Closing, timeoutMs = CHECK_MS): Promise<ClosingCheck> {
  if (!o.start || !o.end) return { lines: [], missing: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("timeout")), timeoutMs); });
    const saved = o.doc ? { doc: o.doc, createdAt: o.createdAt } : o.id ? api<{ doc: TimesheetDoc; createdAt: string }>("GET", `/api/timesheets/${o.id}`).catch(() => null) : null;
    const [r, sheet] = await Promise.race([Promise.all([api<ClosingData>("GET", tcKeys.checklist(o.siteId, o.start, o.end).join("/")), saved]), late]);
    const lines = r.items.filter((i) => NOT_IN_YET.includes(i.id)).map(inWords);
    const square = r.timeSource === "square";
    if (!sheet || (!square && !r.clock)) return { lines: [...lines, NOT_CHECKED], missing: [] };
    const gap = hoursGap(r.clock ?? [], sheet.doc, sheet.createdAt, r.sheets?.filter((x) => x.id !== o.id));
    return { lines: [...lines, ...hoursChecklist(gap).map(inWords)], missing: gap.missing };
  } catch { return { lines: [NOT_CHECKED], missing: [] }; } finally { clearTimeout(timer); }
}

/** Show that it's checking until the answer is in. Null when it's cancelled; pressing the other button early just shows it again. */
async function whileChecking<T>(confirm: Confirm, title: string, work: Promise<T>): Promise<T | null> {
  const done = work.then((value) => ({ value }));
  for (;;) {
    const r = await Promise.race([done, confirm({ title, description: createElement("span", { role: "status" }, "Checking the time clock…"), confirmLabel: "Checking…" })]);
    if (typeof r === "object") return r.value;
    if (!r) return null;
  }
}

/** The timesheet to open with its checklist up. */
let openChecklist: string | null = null;
export function takeCheck(id: string): boolean {
  const mine = openChecklist === id;
  if (mine) openChecklist = null;
  return mine;
}

let asking = false;
/**
 * Ask before marking a timesheet as final, saying first what's still waiting or missing.
 * `onAdd`: adds the missing hours to the open timesheet. Without it, the way on is to open it.
 */
export async function confirmFinal(confirm: Confirm, o: Closing & { title: string; isOwner: boolean; onAdd?: (shifts: ClockShift[]) => void }): Promise<boolean> {
  if (asking) return false; // pressed again while it's open
  asking = true;
  try {
    const check = checkClosing(o);
    // Chosen with Enter in a menu, the same key press would land on the dialog's Cancel if it opened right now.
    await new Promise((r) => setTimeout(r, 80));
    const found = await whileChecking(confirm, o.title, check);
    if (!found) return false;
    const { lines, missing } = found;
    let instead = false;
    const fix = !missing.length ? null : o.onAdd ? (missing.length === 1 ? "Add it" : "Add them") : o.id && !o.doc ? "Open the timesheet" : null;
    const ok = await confirm({
      title: o.title,
      description: createElement("div", null,
        ...lines.map((line, i) => createElement("p", { key: i, className: "mb-2 font-medium text-warning", role: "alert", "data-testid": "text-closing-warning" }, line)),
        fix && createElement(AlertDialogCancel, { key: "fix", className: "mb-3", onClick: () => { instead = true; }, "data-testid": "button-closing-fix" } as object, fix),
        createElement("p", { key: "what" }, finalizeDescription(o.isOwner))),
      confirmLabel: lines.length ? "Mark as final anyway" : "Mark as final",
    });
    if (instead) {
      if (o.onAdd) o.onAdd(missing);
      else { openChecklist = o.id!; window.location.hash = `#/timesheet/${o.id}`; }
      return false;
    }
    return ok;
  } finally { asking = false; }
}

/** The timesheet with these shifts from the time clock added, except ones it already has. New people get their saved rates from `profile`. */
export function withClockShifts(doc: TimesheetDoc, add: ClockShift[], site: Site, profile: EmployeeConfig[] = []): TimesheetDoc {
  const have = new Set(doc.shifts.map((s) => s.id));
  const fresh = add.filter((s) => !have.has(s.id)).map(({ id, employee, date, start, end, breakMinutes, role, source, note }): Shift => ({ id, employee, date, start, end, breakMinutes, role, source, note }));
  const shifts = [...doc.shifts, ...fresh];
  return { ...doc, shifts, employees: syncEmployees(shifts, doc.employees, site, profile) };
}
