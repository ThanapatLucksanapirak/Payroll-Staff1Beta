// People without "See pay rates and money totals" get 0 for every amount. Those
// zeros are only for looking at: saved back, they would replace the real pay.
// The server marks what it sent that way, and refuses to take it back
// (server/permissions.ts); the timesheet editor never saves it (hooks/useTimesheet.ts).
// Pure, no imports: used by the server and the page.

/** On every object whose amounts were replaced by 0, and on the timesheet they belong to. Copies and edits keep it. */
export const PAY_HIDDEN = "payHidden";

/** Whether anything in it was sent with hidden amounts. */
export function hasHiddenPay(value: unknown): boolean {
  const todo: unknown[] = [value];
  while (todo.length) {
    const v = todo.pop();
    if (!v || typeof v !== "object") continue;
    if ((v as Record<string, unknown>)[PAY_HIDDEN] === true) return true;
    for (const x of Array.isArray(v) ? v : Object.values(v)) if (x && typeof x === "object") todo.push(x);
  }
  return false;
}

interface Amounts { employees?: unknown; manualEmployees?: unknown; payExtras?: unknown }

/** The amounts typed into a timesheet, by the person (or tips day) they are for. */
function typedAmounts(doc: Amounts | null | undefined): Map<string, number> {
  const out = new Map<string, number>();
  const list = (v: unknown): any[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
  const put = (key: string, v: unknown) => out.set(key, Number(v) || 0);
  const lines = (who: string, p: any) => {
    put(`${who}|split`, p.splitCashAmount);
    for (const kind of ["bonuses", "deductions", "payDates"]) list(p[kind]).forEach((x, i) => put(`${who}|${kind}|${i}`, x.amount));
  };
  for (const e of list(doc?.employees)) {
    const who = `e:${String(e.name ?? "").trim().replace(/\s+/g, " ").toLowerCase()}`;
    for (const k of ["fullDayRate", "halfDayRate", "hourlyRate"]) put(`${who}|${k}`, e[k]);
    for (const [day, a] of Object.entries(e.adjustments ?? {})) put(`${who}|dock|${day}`, (a as any)?.dockAmount);
    lines(who, e);
  }
  for (const m of list(doc?.manualEmployees)) { put(`m:${m.id}|lump`, m.lumpSum); lines(`m:${m.id}`, m); }
  const tips = (doc?.payExtras as any)?.tips;
  if (tips) { put("tips", tips.total); for (const [day, v] of Object.entries(tips.perDay ?? {})) put(`tips|${day}`, v); }
  return out;
}

/**
 * Zeros that carry no mark (sent before there was one): every amount the real
 * timesheet has is 0 here. Clearing the only amount looks the same, so this is
 * only for pages and copies that can't say they had the real amounts.
 */
export function looksZeroed(doc: Amounts | null | undefined, real: Amounts | null | undefined): boolean {
  const here = typedAmounts(doc);
  const both = [...typedAmounts(real)].filter(([k, v]) => v !== 0 && here.has(k));
  return both.length > 0 && both.every(([k]) => here.get(k) === 0);
}
