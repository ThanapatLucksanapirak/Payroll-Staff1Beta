// Pre-payroll checklist: everything still wrong for a pay period, as plain
// lines that each say where to fix it. Pure: the server builds the time-clock
// lines, and the timesheet workspace adds lines from the payroll result.
import type { AnalysisResult, EmployeeConfig, ManualEmployee, Shift } from "./schema";
import { type WorkDay, ISSUE_LABELS, groupShifts, openIssues } from "./punchIssues";
import { type FixRequest, FIX_MAX_AGE_DAYS } from "./kiosk";
import { type Punch, STALE_SHIFT_HOURS } from "./punches";
import { addDays, daysBetween, formatTime, instantToLocal } from "./dates";
import { employeeKey } from "./engine";

export type ChecklistSeverity = "fix" | "review";

export interface ChecklistItem {
  id: string;
  severity: ChecklistSeverity;
  title: string;
  detail: string;
  count: number;
  /** In-app route that fixes it (hash route, e.g. "/live/fix/2026-11-01/2026-11-14"). */
  href: string | null;
  /** In the timesheet workspace: the tab that fixes it. */
  tab?: "payroll" | "rates" | "shifts";
  linkLabel: string;
  names: string[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => a.localeCompare(b));
const listNames = (names: string[], max = 4) => (names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`);

/**
 * Requests still waiting on Live (punches held from an offline tablet, and "I forgot to
 * clock in" ones) that belong to a pay period. Each counts on the day its shift started in
 * the location's time zone, worked out together with the saved `punches`, like the hours
 * import does. When the day isn't certain it counts on each day it could be, so a waiting
 * punch may show in two periods but never in none.
 */
export function waitingIn(requests: FixRequest[], punches: Punch[], period: { start: string; end: string }, timezone: string, now = Date.now()): FixRequest[] {
  const pending = requests.filter((r) => r.status === "pending");
  if (!pending.length) return [];
  const day = (t: number) => instantToLocal(new Date(t).toISOString(), timezone).date;
  const longest = STALE_SHIFT_HOURS * 3600_000;
  const arrived = (r: FixRequest) => Date.parse(r.createdAt) || now;
  // A tablet's clock can be ahead: a punch can't be later than when it arrived.
  const time = (r: FixRequest) => Math.min(Date.parse(r.at) || arrived(r), arrived(r));
  const group = groupShifts([...punches, ...pending.filter((r) => !r.folded).map((r): Punch => ({
    id: r.id, siteId: "", employeeId: r.employeeId || `name:${r.employeeName}`, employeeName: r.employeeName, type: r.type, at: new Date(time(r)).toISOString(),
    source: "kiosk", deviceId: null, note: "", createdAt: r.createdAt, editedAt: null, edits: [],
  }))], timezone, now);
  const shiftOf = new Map(group.shifts.flatMap((s) => s.punches.map((p) => [p.id, s] as const)));
  const within = (from: string, to = from) => from <= period.end && to >= period.start;
  return pending.filter((r) => {
    const t = time(r);
    if (r.folded) return within(day(t - longest), day(Date.parse(r.foldedUntil!) || arrived(r)));
    // Far older than any tablet stays offline: its clock may have been wrong, so count when it arrived too.
    if (arrived(r) - t > FIX_MAX_AGE_DAYS * 86_400_000 && within(day(arrived(r)))) return true;
    if (r.type === "in") return within(day(t));
    const shift = shiftOf.get(r.id);
    if (shift && within(shift.date)) return true;
    // A clock-out or break with no clock-in, or one too long ago to be the same shift: it may have started the evening before.
    return (!shift || t - Date.parse(shift.in.at) > longest) && within(day(t - longest), day(t));
  });
}

/** Lines from the time clock: punches waiting on Live, open shifts, punch problems, auto-closed and unapproved days, missing rates. */
export function punchChecklist(days: WorkDay[], period: { start: string; end: string }, noRate: string[] = [], waiting: FixRequest[] = []): ChecklistItem[] {
  const fixHref = `/live/fix/${period.start}/${period.end}`;
  const items: ChecklistItem[] = [];
  if (waiting.length) {
    const names = uniq(waiting.flatMap((r) => (r.folded ? r.folded.map((x) => x.name) : [r.employeeName])));
    const count = waiting.reduce((n, r) => n + (r.folded ? r.foldedCount! : 1), 0);
    items.push({ id: "waiting", severity: "fix", title: `${plural(count, "punch is", "punches are")} waiting on Live`, detail: `${listNames(names)}. They aren't in the hours until a manager approves them.`, count, href: "/live", linkLabel: "Open Live", names });
  }
  const working = days.filter((d) => d.working);
  if (working.length) {
    const names = uniq(working.map((d) => d.employeeName));
    items.push({ id: "working", severity: "fix", title: `${plural(names.length, "person is", "people are")} still clocked in`, detail: `${listNames(names)}. Their current shift isn't in the hours yet.`, count: working.length, href: "/live", linkLabel: "Open Live", names });
  }
  const issues = openIssues(days);
  const fix = issues.filter((i) => i.severity === "fix");
  if (fix.length) {
    const names = uniq(fix.map((i) => i.employeeName));
    const kinds = uniq(fix.map((i) => ISSUE_LABELS[i.kind].toLowerCase()));
    items.push({ id: "punch-problems", severity: "fix", title: `${plural(fix.length, "punch problem")} to fix`, detail: `${kinds.join(", ")} · ${listNames(names)}`, count: fix.length, href: fixHref, linkLabel: "Fix punches", names });
  }
  const auto = issues.filter((i) => i.kind === "auto_closed");
  if (auto.length) {
    const names = uniq(auto.map((i) => i.employeeName));
    items.push({ id: "auto-closed", severity: "review", title: `${plural(auto.length, "shift")} closed automatically`, detail: `Forgot to clock out: ${listNames(names)}. Set the real time or approve the day.`, count: auto.length, href: fixHref, linkLabel: "Review", names });
  }
  const other = issues.filter((i) => i.severity === "review" && i.kind !== "auto_closed");
  if (other.length) {
    const names = uniq(other.map((i) => i.employeeName));
    const kinds = uniq(other.map((i) => ISSUE_LABELS[i.kind].toLowerCase()));
    items.push({ id: "review", severity: "review", title: `${plural(other.length, "shift")} to double-check`, detail: `${kinds.join(", ")} · ${listNames(names)}`, count: other.length, href: fixHref, linkLabel: "Review", names });
  }
  const unapproved = days.filter((d) => !d.approved && !d.working);
  if (unapproved.length) {
    const names = uniq(unapproved.map((d) => d.employeeName));
    const stale = unapproved.filter((d) => d.approvalStale).length;
    const clean = unapproved.filter((d) => d.clean).length;
    items.push({
      id: "unapproved", severity: "review", title: `${plural(unapproved.length, "day")} not approved`,
      detail: [`${listNames(names)}`, clean ? `${clean} clean, ready to approve` : "", stale ? `${stale} changed after approval` : ""].filter(Boolean).join(" · "),
      count: unapproved.length, href: fixHref, linkLabel: "Approve days", names,
    });
  }
  const missing = uniq(noRate);
  if (missing.length) {
    items.push({ id: "no-rate", severity: "fix", title: `${plural(missing.length, "employee")} with no pay rate`, detail: `${listNames(missing)}. Set a rate in the timesheet's Rates tab (and save it for next time).`, count: missing.length, href: "/timesheets", linkLabel: "Open timesheets", tab: "rates", names: missing });
  }
  return items;
}

// ── Hours the time clock has and a draft lacks ───────────────────────────────
/** A finished shift on the time clock, as the hours import gives it, with what tells whether a draft already has it. */
export interface ClockShift extends Shift {
  employeeId: string;
  /** The names this person's hours can be under. */
  names: string[];
  /** When the clock first had all of it: long after the shift when a punch was approved or added late. */
  doneAt: string;
  /** Its clock-in and clock-out reached the server as they happened, not approved, added or sent later. */
  onTime?: boolean;
  /** When its punches were last corrected, or null. */
  correctedAt: string | null;
  /** The start and end it had before corrections, in minutes like `start` and `end`. */
  was?: { start: number[]; end: number[] };
  /** Left out of pay in the location's saved rates. */
  excluded?: boolean;
}

/** Add to imported shifts what the time clock knows about each. `names`: by employee id. */
export function clockShifts(imported: Shift[], punches: Punch[], o: { timezone: string; names?: Record<string, string[]>; excluded?: Set<string>; now?: number }): ClockShift[] {
  const minute = (iso: string) => Math.floor(Date.parse(iso) / 60_000);
  const last = (xs: string[]) => xs.reduce((a, b) => (b > a ? b : a), "");
  const groups = new Map(groupShifts([...punches], o.timezone, o.now).shifts.map((g) => [`ki_${g.in.id}`, g]));
  return imported.flatMap((s) => {
    const g = groups.get(s.id);
    if (!g?.out) return [];
    const ends = [g.in, g.out], rest = g.punches.filter((p) => !ends.includes(p));
    // A punch that was something else at first (a break start turned into a clock-out) counts from when it was changed.
    const since = (p: Punch) => last([p.createdAt, ...p.edits.filter((e) => e.before && e.before.type !== p.type).map((e) => e.editedAt)]);
    const doneAt = last(ends.map(since));
    // Edited punches, and breaks added once the shift was already complete.
    const corrected = last([...g.punches.flatMap((p) => p.edits.map((e) => e.editedAt).concat(p.editedAt ?? [])), ...rest.map((p) => p.createdAt).filter((at) => at > doneAt)]);
    const began = instantToLocal(g.in.at, o.timezone).minutes;
    const before = (p: Punch) => p.edits.flatMap((e) => (e.before ? [e.before.at] : []));
    const start = before(g.in).map((at) => { const l = instantToLocal(at, o.timezone); return daysBetween(s.date, l.date) * 1440 + l.minutes; });
    const end = before(g.out).map((at) => began + minute(at) - minute(g.in.at));
    return [{
      ...s, employeeId: g.employeeId, names: [...new Set([s.employee, ...(o.names?.[g.employeeId] ?? [])])],
      doneAt, ...(ends.every((p) => Date.parse(since(p)) - Date.parse(p.at) < 2 * 3600_000) ? { onTime: true } : {}), correctedAt: corrected || null,
      ...(start.length || end.length ? { was: { start: [began, ...start], end } } : {}), ...(o.excluded?.has(employeeKey(s.employee)) ? { excluded: true } : {}),
    }];
  });
}

/** The parts of a draft that say whose hours it has. */
export interface DraftHours {
  shifts: Shift[];
  employees: Pick<EmployeeConfig, "name" | "excluded">[];
  manualEmployees: Pick<ManualEmployee, "name">[];
  /** Where it was made from, for which dates, and its name. */
  source?: string;
  periodStart?: string;
  periodEnd?: string;
  label?: string;
}
/** A shift on another timesheet. `cancelled`: on a day that isn't paid there. */
export type OtherShift = Pick<Shift, "id" | "employee" | "date" | "start" | "end"> & { cancelled?: boolean };
/** Another timesheet of the location around the same dates, with its shifts (not those of people left out of it). */
export interface OtherSheet { id: string; label: string; final: boolean; shifts: OtherShift[] }

/**
 * Finds a shift on other timesheets. Ids from the time clock and Square last, so they tell even
 * when the times or the name were changed; but a timesheet copied to other dates keeps them, so
 * the day has to fit too. Other ids say nothing (a CSV may just number its rows). There, and for
 * hours typed in by hand, it's the same shift when the other timesheet has the person working
 * at least half of it.
 */
export function shiftFinder(sheets: OtherSheet[]) {
  const byId = new Map<string, { sheet: OtherSheet; s: OtherShift }[]>(), byDay = new Map<string, { sheet: OtherSheet; s: OtherShift }[]>();
  const put = (m: typeof byId, k: string, v: { sheet: OtherSheet; s: OtherShift }) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  for (const sheet of sheets) for (const s of sheet.shifts) {
    if (/^(ki|sq)_/.test(s.id)) put(byId, s.id, { sheet, s });
    put(byDay, `${employeeKey(s.employee)}|${s.date}`, { sheet, s });
  }
  return (shift: Pick<Shift, "id" | "date" | "start" | "end">, names: Iterable<string>): { sheet: OtherSheet; there: OtherShift } | null => {
    const same = byId.get(shift.id)?.find((x) => Math.abs(daysBetween(shift.date, x.s.date)) <= 1);
    if (same) return { sheet: same.sheet, there: same.s };
    const found = new Map<OtherSheet, { minutes: number; there: OtherShift }>();
    for (const key of new Set([...names].map(employeeKey))) for (const d of [-1, 0, 1]) for (const { sheet, s } of byDay.get(`${key}|${addDays(shift.date, d)}`) ?? []) {
      const over = Math.min(shift.end, s.end + d * 1440) - Math.max(shift.start, s.start + d * 1440);
      if (over <= 0) continue;
      const f = found.get(sheet);
      found.set(sheet, { minutes: (f?.minutes ?? 0) + over, there: f?.there ?? s });
    }
    for (const [sheet, f] of found) if (f.minutes * 2 >= shift.end - shift.start) return { sheet, there: f.there };
    return null;
  };
}
export interface HoursGap {
  /** On the clock and not in the draft, under the name the draft uses for the person. */
  missing: ClockShift[];
  /** Some of `missing` came after everything the draft has, so nobody can have left it out. */
  late: boolean;
  /** In the draft with other times than the clock has now. `stale`: it has the times from before a correction. */
  changed: { clock: ClockShift; here: Shift; stale: boolean }[];
  /** Not in the draft, but in another open timesheet: adding them here too would pay them twice. */
  elsewhere: { clock: ClockShift; sheet: OtherSheet }[];
  /** In the draft and paid on a closed timesheet already, with the times it has there. */
  paid: { here: Shift; there: OtherShift; sheet: OtherSheet }[];
}

/** Shorter than this is a mis-tap, not hours. */
const MIN_SHIFT = 5;

/**
 * What the time clock has for a period and a draft lacks. A shift from the clock keeps its
 * id in the draft, so one that was edited, renamed or moved there is still known, and its
 * edits are left alone. A shift that isn't there by id counts as covered when the draft has
 * other hours for the person over at least half of it (typed, merged, rounded, or from a
 * CSV or Square). It counts as left out on purpose when the draft was surely offered it:
 * it has another clock shift of that day finished no earlier, or it was made from the clock
 * for those dates well after this one was finished. `createdAt`: when the draft was made.
 * `others`: the location's other timesheets, never this draft itself.
 */
export function hoursGap(clock: ClockShift[], draft: DraftHours, createdAt?: string | null, others: OtherSheet[] = []): HoursGap {
  const here = new Map(draft.shifts.map((s) => [s.id, s]));
  const onClock = new Map(clock.map((s) => [s.id, s]));
  const pay = new Map(draft.employees.map((e) => [employeeKey(e.name), e]));
  const manual = new Set(draft.manualEmployees.map((m) => employeeKey(m.name)));
  const time = (iso: string) => Date.parse(iso) || 0;
  const same = (a: Shift, b: Shift) => a.date === b.date && a.start === b.start && a.end === b.end && a.breakMinutes === b.breakMinutes;
  const overlap = (a: Shift, b: Shift) => { const d = daysBetween(a.date, b.date) * 1440; return Math.max(0, Math.min(a.end, b.end + d) - Math.max(a.start, b.start + d)); };
  // The names the draft uses for each person: they may have been renamed or merged in it.
  const used = new Map<string, Set<string>>();
  for (const c of clock) { const x = here.get(c.id); if (x) used.set(c.employeeId, (used.get(c.employeeId) ?? new Set()).add(x.employee)); }
  const have = clock.filter((c) => { const x = here.get(c.id); return !!x && same(x, c); });
  // Made from the time clock, for which dates (a copy's own date says nothing about the import).
  const madeAt = draft.source === "kiosk" && !/\(copy\)$/.test(draft.label ?? "") ? time(createdAt ?? "") : 0;
  const days = have.map((h) => h.date).sort();
  // Not when a correction moved it here from another day: that day may not have been imported.
  const offered = (c: ClockShift) => !c.was?.start.some((m) => m < 0 || m >= 1440) && (have.some((h) => h.date === c.date && time(h.doneAt) >= time(c.doneAt))
    // The margin is for the time between fetching the hours and creating the timesheet.
    || !!c.onTime && time(c.doneAt) + 12 * 3600_000 < madeAt && c.date >= (draft.periodStart || "9") && c.date <= (draft.periodEnd || "") && days[0] <= c.date && days[days.length - 1] >= c.date);
  const newest = Math.max(0, ...clock.filter((c) => here.has(c.id)).map((c) => time(c.doneAt)));

  const out: HoursGap = { missing: [], late: false, changed: [], elsewhere: [], paid: [] };
  const onOther = shiftFinder(others);
  const paidOn = shiftFinder(others.filter((o) => o.final).map((o) => ({ ...o, shifts: o.shifts.filter((s) => !s.cancelled) })));
  for (const s of draft.shifts) { const x = pay.get(employeeKey(s.employee))?.excluded ? null : paidOn(s, [s.employee]); if (x) out.paid.push({ here: s, ...x }); }
  for (const c of clock) {
    if (c.end - c.start - c.breakMinutes < MIN_SHIFT) continue;
    let x = here.get(c.id);
    const mine = [...(used.get(c.employeeId) ?? [])];
    const names = new Set((x ? [x.employee] : [...c.names, ...mine]).map(employeeKey));
    const set = [...names].map((n) => pay.get(n)).filter((e) => !!e);
    if (set.length ? set.some((e) => e!.excluded) : c.excluded) continue;
    let replaced = false;
    if (!x) {
      if (!mine.length && [...names].some((n) => manual.has(n))) continue; // paid only a typed amount
      const over = draft.shifts.filter((s) => names.has(employeeKey(s.employee)) && overlap(c, s) > 0);
      if (over.reduce((n, s) => n + overlap(c, s), 0) * 2 < c.end - c.start) {
        if (offered(c)) continue;
        const known = mine.length === 1 ? mine[0] : draft.employees.find((e) => names.has(employeeKey(e.name)))?.name;
        const other = onOther(c, names);
        if (other) { if (!other.sheet.final) out.elsewhere.push({ clock: c, sheet: other.sheet }); continue; }
        out.missing.push(known ? { ...c, employee: known } : c);
        if (newest && time(c.doneAt) > newest) out.late = true;
        continue;
      }
      // The clock-in was deleted and added again since: the draft has the one that's gone.
      x = over.find((s) => s.id.startsWith("ki_") && !onClock.has(s.id));
      if (!x) continue;
      replaced = true;
    }
    if (same(x, c)) continue;
    const d = daysBetween(c.date, x.date) * 1440, start = x.start + d, end = x.end + d;
    const stale = replaced || (!!c.was && (start !== c.start || end !== c.end) && [c.start, ...c.was.start].includes(start) && [c.end, ...c.was.end].includes(end));
    // Corrected before the draft was made, and other times here: edited here on purpose.
    if (stale || (c.correctedAt && !(createdAt && time(c.correctedAt) <= time(createdAt)))) out.changed.push({ clock: c, here: x, stale });
  }
  return out;
}

const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const hoursOf = (s: Shift) => (s.end - s.start - s.breakMinutes) / 60;

/** Lines for a draft that lacks hours the time clock has, or has other times for them. */
export function hoursChecklist(gap: HoursGap): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  if (gap.paid.length) {
    const one = gap.paid.length === 1;
    const other = (a: OtherShift, b: Shift) => (a.date === b.date && a.start === b.start && a.end === b.end ? "" : ` (${formatTime(a.start)} to ${formatTime(a.end)} there)`);
    items.push({
      id: "paid-twice", severity: "fix", title: `${plural(gap.paid.length, "shift looks", "shifts look")} already paid on a closed timesheet`,
      detail: `${listNames(gap.paid.map((x) => `${x.here.employee}, ${shortDay(x.here.date)} on “${x.sheet.label}”${other(x.there, x.here)}`), 3)}. Compare the two. If ${one ? "it's the same shift" : "they're the same shifts"}, remove ${one ? "it" : "them"} here, or ${one ? "it's" : "they're"} paid twice.`,
      count: gap.paid.length, href: null, tab: "shifts", linkLabel: "Open Shifts", names: uniq(gap.paid.map((x) => x.here.employee)),
    });
  }
  if (gap.elsewhere.length) {
    const where = uniq(gap.elsewhere.map((x) => `${x.clock.employee} in “${x.sheet.label}”`));
    items.push({
      id: "other-timesheet", severity: "review", title: `${plural(gap.elsewhere.length, "time clock shift is", "time clock shifts are")} in another open timesheet`,
      detail: `${listNames(where)}. Nothing to do here if you're closing that one too.`,
      count: gap.elsewhere.length, href: null, linkLabel: "", names: uniq(gap.elsewhere.map((x) => x.clock.employee)),
    });
  }
  if (gap.missing.length) {
    const by = new Map<string, number>();
    for (const s of gap.missing) by.set(s.employee, (by.get(s.employee) ?? 0) + hoursOf(s));
    const names = uniq([...by.keys()]);
    items.push({
      id: "missing-hours", severity: gap.late ? "fix" : "review", title: `${plural(gap.missing.length, "time clock shift isn't", "time clock shifts aren't")} in this timesheet`,
      detail: `${listNames(names.map((n) => `${n} (${Math.round(by.get(n)! * 100) / 100} h)`))}. ${gap.missing.length === 1 ? "Add it, unless you left it out on purpose." : "Add them, unless you left them out on purpose."}`,
      count: gap.missing.length, href: null, tab: "shifts", linkLabel: gap.missing.length === 1 ? "Add it" : "Add them", names,
    });
  }
  if (gap.changed.length) {
    const times = (s: Shift) => `${formatTime(s.start)} to ${formatTime(s.end)}${s.breakMinutes ? `, ${s.breakMinutes} min break` : ""}`;
    items.push({
      id: "changed-hours", severity: gap.changed.some((c) => c.stale) ? "fix" : "review", title: `${plural(gap.changed.length, "shift was", "shifts were")} changed on the time clock`,
      detail: `${listNames(gap.changed.map((c) => `${c.here.employee}, ${shortDay(c.clock.date)}: ${times(c.clock)} on the clock, ${times(c.here)} here`), 3)}. Check which is right, and fix it on the Shifts tab.`,
      count: gap.changed.length, href: null, tab: "shifts", linkLabel: "Open Shifts", names: uniq(gap.changed.map((c) => c.here.employee)),
    });
  }
  return items;
}

/** Lines from a computed timesheet: flagged days, missing rates and other engine warnings. */
export function timesheetChecklist(result: Pick<AnalysisResult, "employees" | "warnings">): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  // Flagged days change pay only for day-rate staff (the "Pay for flagged days" rule). Hourly staff are
  // paid for the hours worked either way, so for them it's a check of the times, not a pay decision.
  const flaggedOf = (hourly: boolean) => result.employees
    .filter((e) => !e.excluded && (e.payBasis === "hourly") === hourly)
    .flatMap((e) => e.days.filter((d) => d.dayType === "flagged" && !d.cancelled).map(() => e.name));
  const flagged = flaggedOf(false);
  const flaggedHourly = flaggedOf(true);
  const total = flagged.length + flaggedHourly.length;
  if (total) {
    const names = uniq([...flagged, ...flaggedHourly]);
    const parts = [
      flagged.length ? `Day rate: ${listNames(uniq(flagged))}. Open a day on the Payroll tab to count it as a full or half day.` : "",
      flaggedHourly.length ? `${flagged.length ? "Hourly: " : ""}${listNames(uniq(flaggedHourly))}. Hourly staff are paid for the hours worked, so just check the times look right.` : "",
    ].filter(Boolean);
    items.push({ id: "flagged", severity: "review", title: `${plural(total, "flagged day")}`, detail: parts.join(" "), count: total, href: null, tab: "payroll", linkLabel: "Review flagged days", names });
  }
  const noRate = uniq(result.warnings.filter((w) => w.employee && /no pay rate/i.test(w.message)).map((w) => w.employee!));
  if (noRate.length) {
    items.push({ id: "no-rate", severity: "fix", title: `${plural(noRate.length, "employee")} with no pay rate`, detail: listNames(noRate), count: noRate.length, href: null, tab: "rates", linkLabel: "Open Rates", names: noRate });
  }
  const shiftWarn = result.warnings.filter((w) => w.level === "warn" && !/no pay rate/i.test(w.message));
  if (shiftWarn.length) {
    const names = uniq(shiftWarn.map((w) => w.employee ?? "").filter(Boolean));
    items.push({ id: "shift-warnings", severity: "review", title: `${plural(shiftWarn.length, "shift warning")}`, detail: uniq(shiftWarn.map((w) => w.message)).slice(0, 2).join(" · "), count: shiftWarn.length, href: null, tab: "shifts", linkLabel: "Open Shifts", names });
  }
  return items;
}

/** Merge time-clock and timesheet lines; the timesheet's own rate check replaces the saved-rates one. */
export function mergeChecklists(punch: ChecklistItem[], timesheet: ChecklistItem[] | null): ChecklistItem[] {
  if (!timesheet) return punch;
  const out = [...punch.filter((i) => i.id !== "no-rate"), ...timesheet];
  const rank: Record<ChecklistSeverity, number> = { fix: 0, review: 1 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
