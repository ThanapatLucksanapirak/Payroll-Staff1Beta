// Invented payrolls for tests/pay-safety.test.ts. Nothing here is real: names,
// rates and hours are made up from a fixed seed, so every computer builds exactly
// the same timesheets.
//
// Changing anything in this file changes the timesheets, and then the saved
// results in tests/fixtures/pay-safety no longer match. Add new cases as a new
// list instead of editing these.
import { createHash } from "node:crypto";
import { docToMeta, rowToDoc, type StoredRow } from "../shared/legacy";
import { computeTimesheet } from "../shared/payExtras";
import type { AnalysisResult, Category, EmployeeConfig, ManualEmployee, Shift, SiteRules, TimesheetDoc } from "../shared/schema";

export interface PayCase { id: string; doc: TimesheetDoc; categories: Category[] }

// ── Seeded choices ───────────────────────────────────────────────────────────
interface Dice { chance(p: number): boolean; pick<T>(xs: T[]): T; int(a: number, b: number): number }
function dice(seed: number): Dice {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p) => next() < p, pick: (xs) => xs[Math.floor(next() * xs.length)], int: (a, b) => a + Math.floor(next() * (b - a + 1)) };
}

/** Always in UTC, so the computer's time zone makes no difference. */
const plusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

// ── Building blocks ──────────────────────────────────────────────────────────
/** Every rule written out as the live version stores it, so a later change to the defaults can't change these timesheets. */
const RULES: SiteRules = {
  classificationMethod: "cutoffs", clockInCutoff: 660, clockOutCutoff: 1230, graceMinutes: 0, weekdayOverrides: {}, fullDayMinHours: 8, halfDayMinHours: 4,
  flaggedDayPay: "none", mergeSameDayShifts: true, minShiftMinutes: 0, roundingMinutes: 0, deductUnpaidBreaks: true, overtimeEnabled: false,
  overtimeWeeklyHours: 40, overtimeDailyHours: 0, overtimeMultiplier: 1.5, weekStartsOn: 1, timezone: "America/New_York", defaultNetPay: true,
  payPeriod: "biweekly", payPeriodAnchor: "", longShiftWarningHours: 14, defaultPaymentMethod: "bank",
};

// First letters differ and are plain A to Z, so the alphabetical order does not depend on the server's language settings.
const NAMES = ["Ana Ruiz", "Ben Okafor", "Dov Levi", "Eun Seo", "Fay Moss", "Gus Lang"];

const category = (id: string, name: string, x: Partial<Category>): Category => ({ id, name, siteId: null, payBasis: "day_rate", fullDayRate: 0, halfDayRate: 0, hourlyRate: 0, isNetPay: true, ...x });
const CATEGORIES: Category[] = [
  category("server", "Server", { payBasis: "hourly", hourlyRate: 18.25 }),
  category("cook", "Cook", { fullDayRate: 210, halfDayRate: 105 }),
];

const person = (name: string, x: Partial<EmployeeConfig>): EmployeeConfig => ({
  name, categoryId: "custom", payBasis: "day_rate", fullDayRate: 0, halfDayRate: 0, hourlyRate: 0, isNetPay: true, adjustments: {}, bonuses: [], deductions: [],
  excluded: false, note: "", paymentMethod: "default", splitCashAmount: 0, ...x,
});
const shift = (id: string, employee: string, date: string, start: number, end: number, breakMinutes = 0): Shift =>
  ({ id, employee, date, start, end, breakMinutes, role: "", source: "kiosk", note: "" });
const timesheet = (x: Pick<TimesheetDoc, "shifts" | "employees" | "rules"> & Partial<TimesheetDoc>): TimesheetDoc =>
  ({ siteId: "invented", label: "", filename: "", source: "manual", status: "draft", notes: "", periodStart: "", periodEnd: "", manualEmployees: [], ...x });

// ── Mixed timesheets ─────────────────────────────────────────────────────────
/** One invented timesheet with a random mix of everything that affects pay. */
function mixed(id: string, seed: number, weeklyLimits: number[], size: { people: [number, number]; days: number }): PayCase {
  const { chance, pick, int } = dice(seed);
  // Includes a leap day, the year end and both clock changes.
  const start = plusDays(pick(["2026-01-05", "2026-02-23", "2026-03-02", "2026-06-15", "2026-10-26", "2026-12-21", "2028-02-21"]), int(0, 6));
  const someDay = () => plusDays(start, int(0, size.days - 1));
  const rules: SiteRules = {
    ...RULES, classificationMethod: pick(["cutoffs", "hours"]), clockInCutoff: pick([540, 660, 720]), clockOutCutoff: pick([1020, 1230, 60]), graceMinutes: pick([0, 0, 10]),
    weekdayOverrides: chance(0.3) ? { "0": { clockInCutoff: 780, clockOutCutoff: 1140 } } : {}, fullDayMinHours: pick([8, 7.5]),
    flaggedDayPay: pick(["none", "half", "full"]), mergeSameDayShifts: chance(0.7), minShiftMinutes: pick([0, 15]), roundingMinutes: pick([0, 0, 5, 15]), deductUnpaidBreaks: chance(0.8),
    overtimeEnabled: chance(0.75), overtimeWeeklyHours: pick(weeklyLimits), overtimeDailyHours: pick([0, 0, 8]), overtimeMultiplier: pick([1.5, 2]), weekStartsOn: pick([0, 1, 1, 6]),
    defaultPaymentMethod: pick(["bank", "cash", "check"]),
  };
  const names = NAMES.slice(0, int(...size.people));

  const shifts: Shift[] = [];
  names.forEach((name, p) => {
    for (let d = 0; d < size.days; d++) {
      if (chance(0.25)) continue;
      const parts = chance(0.2) ? 2 : 1;
      let at = pick([360, 540, 600, rules.clockInCutoff, 720, 1000, 1080]);
      for (let k = 0; k < parts; k++) {
        const end = at + Math.round(pick([10, 239, 240, 300, 479, 480, 481, 540, 600, 900]) / parts);
        // Some names are typed differently, and some shifts have no clock-out.
        shifts.push(shift(`s${p}-${d}-${k}`, chance(0.1) ? `  ${name.toUpperCase()} ` : name, plusDays(start, d), at, chance(0.02) ? at : end, pick([0, 0, 30, 45])));
        at = end + 60;
      }
    }
  });

  const employees = names.map((name) => {
    const day = someDay();
    const [y, m, d] = day.split("-").map(Number);
    return person(name, {
      categoryId: pick(["custom", "custom", "server", "cook"]), payBasis: pick(["hourly", "hourly", "day_rate"]), fullDayRate: 180, halfDayRate: 90.5, hourlyRate: pick([15, 17.333, 20.1]),
      isNetPay: chance(0.5), excluded: chance(0.05),
      adjustments: chance(0.4) ? { [day]: pick<EmployeeConfig["adjustments"][string]>([{ cancelled: true }, { overrideStatus: "full_day" }, { overrideStatus: "absent" }, { dockAmount: 12.35 }]) } : {},
      bonuses: chance(0.3) ? [{ date: pick(["", day, `${m}/${d}/${y}`]), description: "Bonus", amount: 25.005 }] : [],
      deductions: chance(0.2) ? [{ description: "Deduction", amount: pick([10, 10, 5000]) }] : [],
      paymentMethod: pick(["default", "cash", "check", "split"]), splitCashAmount: pick([100, 350.5]),
      ...(chance(0.25) ? {
        rateHistory: [
          { until: plusDays(start, 3), categoryId: "custom", payBasis: "day_rate" as const, fullDayRate: 150, halfDayRate: 75, hourlyRate: 0 },
          { until: plusDays(start, 7), categoryId: pick(["custom", "server"]), payBasis: "hourly" as const, fullDayRate: 0, halfDayRate: 0, hourlyRate: 14 },
        ].slice(int(0, 1)),
      } : {}),
    });
  });

  const manualEmployees: ManualEmployee[] = chance(0.3) ? [{
    id: "m1", name: "Hal Berg", payMode: pick(["lump_sum", "by_date"]), lumpSum: 350, payDates: [{ date: someDay(), amount: 120.4, note: "" }, { date: someDay(), amount: 80, note: "Extra" }],
    isNetPay: chance(0.5), bonuses: chance(0.5) ? [{ description: "Bonus", amount: 40 }] : [], deductions: [], excluded: false, categoryId: "custom", paymentMethod: pick(["default", "split"]), splitCashAmount: 100,
  }] : [];

  const tips = pick<NonNullable<TimesheetDoc["payExtras"]>["tips"]>([
    null,
    { mode: "total", total: 333.33, perDay: {}, split: "hours", points: {} },
    { mode: "per_day", total: 0, perDay: { [someDay()]: 90.01, [someDay()]: 45 }, split: "points", points: { server: 1.5, cook: 0.5 } },
  ]);
  const payExtras: TimesheetDoc["payExtras"] = chance(0.6) ? {
    holidays: chance(0.7) ? [{ id: "h", date: someDay(), name: "Holiday", kind: pick(["multiplier", "flat"]), multiplier: 1.5, flatBonus: 30 }] : [],
    recurring: chance(0.7) ? [{ sourceId: "r1", employee: names[0], kind: "deduction", description: "Uniform", amount: 7.5 }, { sourceId: "r2", employee: names[1], kind: "bonus", description: "Phone", amount: 12.25 }] : [],
    skippedRecurring: [],
    advances: chance(0.7) ? [{ advanceId: "a1", employee: names[1], description: "Advance", scheduled: 50, remaining: 80 }, { advanceId: "a2", employee: names[0], description: "Loan", scheduled: 900, remaining: 1500 }] : [],
    tips,
  } : undefined;

  const period = chance(0.7) ? { periodStart: start, periodEnd: plusDays(start, size.days - 1) } : {};
  return { id, categories: CATEGORIES, doc: timesheet({ shifts, employees, manualEmployees, rules, ...period, ...(payExtras ? { payExtras } : {}) }) };
}

const many = (n: number, make: (i: number) => PayCase) => Array.from({ length: n }, (_, i) => make(i + 1));
const no = (i: number) => String(i).padStart(3, "0");
const NORMAL = { people: [2, 6] as [number, number], days: 14 };

// ── Two restaurants, one person at both ──────────────────────────────────────
/**
 * Two invented restaurants in the same pay week. Dana Reyes works at both:
 * 30 hours at Harbor Grill and 24 at Uptown Cafe, so 54 together, but under the
 * 40-hour limit at each. Each restaurant has its own rules and its own employee
 * id for her, as the app stores them today.
 */
export const TWO_RESTAURANTS = (() => {
  const week = "2026-06-15"; // a Monday
  const day = (n: number) => plusDays(week, n);
  const site = (siteId: string, name: string, employeeIds: Record<string, string>, rules: Partial<SiteRules>, employees: EmployeeConfig[], shifts: Shift[]) => ({
    siteId, name, employeeIds,
    doc: timesheet({ siteId, label: name, periodStart: day(0), periodEnd: day(6), rules: { ...RULES, overtimeEnabled: true, ...rules }, employees, shifts }),
  });
  return {
    shared: { name: "Dana Reyes", weekStart: week, hours: { harbor: 30, uptown: 24 } },
    harbor: site("harbor", "Harbor Grill", { "Dana Reyes": "harbor-emp-1", "Ben Okafor": "harbor-emp-2" }, { payPeriod: "weekly" },
      [person("Dana Reyes", { payBasis: "hourly", hourlyRate: 18 }), person("Ben Okafor", { payBasis: "hourly", hourlyRate: 17 })],
      [...[0, 1, 2].map((d) => shift(`h-dana-${d}`, "Dana Reyes", day(d), 540, 1140)), ...[0, 1, 2, 3, 4].map((d) => shift(`h-ben-${d}`, "Ben Okafor", day(d), 600, 1140))]),
    uptown: site("uptown", "Uptown Cafe", { "Dana Reyes": "uptown-emp-7", "Eun Seo": "uptown-emp-8" }, { payPeriod: "weekly", overtimeDailyHours: 8, weekStartsOn: 0 },
      [person("Dana Reyes", { payBasis: "hourly", hourlyRate: 21.5 }), person("Eun Seo", { categoryId: "cook" })],
      [...[3, 4, 5].map((d) => shift(`u-dana-${d}`, "Dana Reyes", day(d), 660, 1140)), ...[1, 2, 3].map((d) => shift(`u-eun-${d}`, "Eun Seo", day(d), 600, 1260))]),
  };
})();

// ── Right at a limit ─────────────────────────────────────────────────────────
const MONDAY = "2026-06-15";
const at20 = (name: string) => person(name, { payBasis: "hourly", hourlyRate: 20 });
/** Small timesheets a person can check by hand, for limits the mixed ones never land on. */
const edgeCases = (): PayCase[] => {
  // $60 an hour, so each paid minute is $1.
  const punches = (minShiftMinutes: number) => timesheet({
    rules: { ...RULES, minShiftMinutes, flaggedDayPay: "full" },
    employees: [person("Ana Ruiz", { payBasis: "hourly", hourlyRate: 60 }), person("Ben Okafor", { fullDayRate: 100, halfDayRate: 50 }), person("Dov Levi", { payBasis: "hourly", hourlyRate: 60 })],
    shifts: [
      ...[14, 15, 16].map((minutes, d) => shift(`a${d}`, "Ana Ruiz", plusDays(MONDAY, d), 780, 780 + minutes)),
      ...[14, 15].map((minutes, d) => shift(`b${d}`, "Ben Okafor", plusDays(MONDAY, d), 780, 780 + minutes)),
      shift("d0", "Dov Levi", MONDAY, 780, 797, 5), // 17 minutes, 12 of them paid: the break doesn't make it a short punch
    ],
  });
  const advance = (advanceId: string, employee: string, scheduled: number, remaining: number) => ({ advanceId, employee, description: "Advance", scheduled, remaining });
  return [
    // 14 minutes is too short, 15 and 16 are paid: Ana 31, Ben 100, Dov 12.
    { id: "edge-short-punch-limit-15", doc: punches(15), categories: [] },
    // No limit: Ana 45, Ben 200, Dov 12.
    { id: "edge-short-punch-no-limit", doc: punches(0), categories: [] },
    // Three separate shifts of 4 hours in one day share one daily limit of 8: 160 + 4 hours at time and a half = 280.
    {
      id: "edge-three-shifts-one-daily-limit", categories: [], doc: timesheet({
        rules: { ...RULES, mergeSameDayShifts: false, overtimeEnabled: true, overtimeDailyHours: 8 }, employees: [at20("Ana Ruiz")],
        shifts: [360, 660, 960].map((start, i) => shift(`t${i}`, "Ana Ruiz", MONDAY, start, start + 240)),
      }),
    },
    // Everyone earns 160. Never more than is owed: Ana pays back 30 (not 100), Dov 30.50 and then 50,
    // Eun exactly 40. Never more than the pay: Ben 160 of the 200 he owes.
    {
      id: "edge-advance-more-than-owed", categories: [], doc: timesheet({
        rules: RULES, employees: ["Ana Ruiz", "Ben Okafor", "Dov Levi", "Eun Seo"].map(at20),
        shifts: ["Ana Ruiz", "Ben Okafor", "Dov Levi", "Eun Seo"].map((name, i) => shift(`s${i}`, name, MONDAY, 600, 1080)),
        payExtras: {
          holidays: [], recurring: [], skippedRecurring: [], tips: null,
          advances: [advance("a1", "Ana Ruiz", 100, 30), advance("b1", "Ben Okafor", 500, 200), advance("d1", "Dov Levi", 100, 30.5), advance("d2", "Dov Levi", 50, 80), advance("e1", "Eun Seo", 40, 40)],
        },
      }),
    },
  ];
};

// ── The lists ────────────────────────────────────────────────────────────────
/** Pay that must not change. No case here has a weekly overtime limit of 0. */
export const lockedCases = (): PayCase[] => [
  ...many(500, (i) => mixed(`mixed-${no(i)}`, 1000 + i, [40, 40, 44, 30], NORMAL)),
  ...[TWO_RESTAURANTS.harbor, TWO_RESTAURANTS.uptown].map((r) => ({ id: `two-restaurants-${r.siteId}`, doc: r.doc, categories: CATEGORIES })),
  ...edgeCases(),
];
/**
 * Overtime on, with a weekly limit of 0. Kept apart because what 0 means is
 * being changed on purpose, from "every hour is overtime" to "no weekly limit".
 */
export const zeroWeeklyLimitCases = (): PayCase[] =>
  many(60, (i) => { const c = mixed(`zero-weekly-limit-${no(i)}`, 9000 + i, [0], NORMAL); c.doc.rules.overtimeEnabled = true; return c; });

/** Timesheets to finalize. Small ones: what was paid is saved in full in fixtures/pay-safety/finals.json. */
export const casesToFinalize = (): PayCase[] => many(12, (i) => mixed(`final-${no(i)}`, 5000 + i, [40, 30], { people: [2, 2], days: 6 }));

// ── Saving and loading, as the server does ───────────────────────────────────
export type SavedRow = StoredRow & { id: string };
export function save(c: PayCase, status: "draft" | "final", result: AnalysisResult | null): SavedRow {
  return JSON.parse(JSON.stringify({
    id: c.id, site_id: c.doc.siteId, wages_json: c.doc.employees, manual_employees_json: c.doc.manualEmployees, meta_json: docToMeta({ ...c.doc, status }), result_json: result,
  }));
}
export const load = (row: SavedRow): TimesheetDoc => rowToDoc(row, { defaultSiteId: "invented", rules: RULES });

/** A finalized timesheet opened later, after every category rate went up by a tenth. */
export const openLater = (row: SavedRow): PayCase => ({
  id: row.id, doc: load(row),
  categories: CATEGORIES.map((c) => ({ ...c, fullDayRate: c.fullDayRate * 1.1, halfDayRate: c.halfDayRate * 1.1, hourlyRate: c.hourlyRate * 1.1 })),
});

// ── Results as text ──────────────────────────────────────────────────────────
/** The same value with every object's keys in order; fields that aren't set are left out. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]));
}
export const hashOf = (r: AnalysisResult) => createHash("sha256").update(JSON.stringify(sorted(r))).digest("hex").slice(0, 16);

/** The figures a person would check, as "name: value" pairs: the run's totals, then what each person is paid. */
export function figures(r: AnalysisResult): string[] {
  const t = r.totals;
  const money = (n: number) => n.toFixed(2);
  return [
    `Total pay: ${money(t.totalPay)}`, `Bonuses: ${money(t.bonuses)}`, `Deductions: ${money(t.deductions)}`, `Hours: ${money(t.hours)}`, `Overtime: ${money(t.overtimeHours)}`,
    `Days: ${t.fullDays}/${t.halfDays}/${t.flaggedDays}`, `Cash: ${money(t.cash)}`, `Bank: ${money(t.bank)}`, `Check: ${money(t.check)}`,
    ...r.employees.map((e) => `${e.name}: ${money(e.totalPay)}`),
  ];
}

/** What a timesheet has in it that affects pay, judged from the result where possible. */
export function features({ doc }: PayCase, r: AnalysisResult): string[] {
  const { rules } = doc;
  const days = r.employees.filter((e) => !e.isManual).flatMap((e) => e.days.map((d) => ({ ...d, basis: e.payBasis })));
  const overDaily = days.some((d) => rules.overtimeDailyHours > 0 && d.overtimeHours > 0 && d.hours > rules.overtimeDailyHours);
  const has: [string, boolean][] = [
    ["final", doc.status === "final"],
    ["day rate", days.some((d) => d.basis === "day_rate" && d.pay > 0)],
    ["hourly", days.some((d) => d.basis === "hourly" && d.pay > 0)],
    ["weekly overtime", days.some((d) => d.overtimeHours > 0 && !(rules.overtimeDailyHours > 0 && d.hours > rules.overtimeDailyHours))],
    ["daily overtime", overDaily],
    ["rate history", doc.employees.some((e) => !!e.rateHistory?.length)],
    ["bonuses", r.employees.some((e) => e.totalBonuses > 0)],
    ["deductions", r.employees.some((e) => e.totalDeductions > 0)],
    ["owes more than pay", r.employees.some((e) => !e.excluded && e.totalPay < 0)],
    ["cash split", r.employees.some((e) => e.payment.method === "split" && e.payment.cash > 0 && e.payment.bank > 0)],
    ["tips", (r.totals.tips ?? 0) > 0],
    ["holidays", (r.totals.holidayPremium ?? 0) > 0],
    ["advances", (r.totals.advanceRepayments ?? 0) > 0],
    ["standing items", (r.totals.recurringBonuses ?? 0) > 0 || (r.totals.recurringDeductions ?? 0) > 0],
    ["manual employees", doc.manualEmployees.length > 0],
    ["overnight shifts", doc.shifts.some((s) => s.end > 1440)],
    ["breaks", rules.deductUnpaidBreaks && doc.shifts.some((s) => s.breakMinutes > 0)],
    ["rounding", rules.roundingMinutes > 0],
    ["cancelled day", days.some((d) => d.cancelled)],
    ["docked pay", r.totals.docked > 0],
    ["split shifts", days.some((d) => d.punches > 1)],
  ];
  return has.filter(([, yes]) => yes).map(([name]) => name);
}

// ── The saved results ────────────────────────────────────────────────────────
/** One line per case: id, hash, then the figures. */
export const toLine = (c: PayCase) => {
  const r = computeTimesheet(c.doc, c.categories);
  return [c.id, hashOf(r), ...figures(r)].join(" | ");
};
