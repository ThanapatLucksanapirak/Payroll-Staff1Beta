// Per-role permissions (Settings → Users → Roles).
//
// Owners and administrators can always do everything. Managers and viewers get
// the permissions ticked for their role; until someone changes them, the
// defaults equal what those roles could do before (see shared/permissions.ts).
//
// Enforcement:
//  - access.ts: a POLICY rule may name a permission. For managers and viewers
//    the permission decides (instead of the rule's role need). Rules without one
//    keep their role need, and routes in a few areas (schedule, approvals,
//    reports) additionally need that area's permission.
//  - Without "pay.view", every numeric money field (rates, amounts, totals,
//    labor cost and sales) in JSON answered to GET /api/* is replaced by 0, so new routes are covered too.
//    Those zeros are marked, and a request that sends them back is refused, whatever access the person has by then.
//  - The bootstrap / me / status payloads carry `user.permissions`, so the UI
//    hides what the user can't use.
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import {
  type Permission, type RolePermissions, ACCOUNTANT_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, LIMITED_ROLES, PERMISSIONS, PERMISSION_INFO,
  normalizeRolePermissions, permissionsForRole,
} from "@shared/permissions";
import { db } from "./db";
import type { DataStore } from "./db/types";
import { actorOf, audit } from "./audit";
import { type UserRecord, isAdmin } from "./users";
import { PAY_HIDDEN, hasHiddenPay, looksZeroed } from "../client/src/components/pay/hiddenPay";

export const PERMISSIONS_KEY = "permissions:roles";

let cache: { store: DataStore; table: RolePermissions; at: number } | null = null;
const CACHE_MS = 5_000;

export function invalidatePermissionsCache() { cache = null; }

/** The current table (defaults when nothing was saved or the database is unreachable). */
export async function getRolePermissions(): Promise<RolePermissions> {
  let store: DataStore;
  try { store = await db(); } catch { return normalizeRolePermissions(null); }
  if (cache && cache.store === store && Date.now() - cache.at < CACHE_MS) return cache.table;
  let raw: unknown = null;
  try {
    const v = await store.getSetting(PERMISSIONS_KEY);
    raw = v ? JSON.parse(v) : null;
  } catch { raw = null; }
  const table = normalizeRolePermissions(raw);
  cache = { store, table, at: Date.now() };
  return table;
}

export async function saveRolePermissions(input: unknown): Promise<RolePermissions> {
  const table = normalizeRolePermissions(input);
  const store = await db();
  await store.setSetting(PERMISSIONS_KEY, JSON.stringify(table));
  cache = { store, table, at: Date.now() };
  return table;
}

export async function permissionsOf(user: Pick<UserRecord, "role">): Promise<Permission[]> {
  if (isAdmin(user)) return [...PERMISSIONS];
  return permissionsForRole(user.role, await getRolePermissions());
}

export async function hasPermission(user: Pick<UserRecord, "role">, perm: Permission): Promise<boolean> {
  if (isAdmin(user)) return true;
  if (user.role === "accountant") return ACCOUNTANT_PERMISSIONS.includes(perm);
  return (await getRolePermissions())[user.role as "manager" | "viewer"]?.[perm] ?? false;
}

// ── Money redaction ──────────────────────────────────────────────────────────
const MONEY_KEY = /^(amount|rate|pay|wage|wages|cash|bank|check|tips?|gross|net|deductions|lumpSum|total_pay|totalPay|cost|salary|sales|labor|bonuses|docked|paidSoFar|installment|perPeriod|repaid)$|(Rate|Pay|Amount|Wages?|Cost|Tips|Salary|Cash|Total|Bonus|Bonuses|Deductions?|Docked|Premium|Repayments)$/;
const NOT_MONEY = new Set(["employeeTotal", "shiftTotal", "hoursTotal", "minutesTotal"]);

// Words that can also be a count or minutes: money only in an object that has the `beside` field.
const MONEY_BESIDE: { beside: string; keys: string[] }[] = [
  { beside: "paidSoFar", keys: ["projected", "remaining"] }, // payroll forecast
  { beside: "advanceId", keys: ["scheduled", "remaining"] }, // an advance on a timesheet, or due on one
  { beside: "repaid", keys: ["remaining"] }, // the list of advances
  { beside: "recurringBonus", keys: ["holiday", "advance"] }, // one person's pay extras
  { beside: "labor", keys: ["pct"] }, // labor % of sales: whoever knows the day's sales can work the labor cost out from it
];

// GET /sites/:id/sales answers { date: amount }, so there is no field name to go by.
const SALES_BY_DATE = /^\/sites\/[^/]+\/sales\/?$/i;
const zeroNumbers = (v: any) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "number" ? 0 : x]));

// A tips pool ({ total, perDay: { date: amount } }) keeps its money under plain names.
const TIP_POOL = /^tips?$/i;
function redactTipPool(t: any, mark: boolean): any {
  const out = { ...t, ...(mark ? { [PAY_HIDDEN]: true } : {}) };
  if (typeof out.total === "number") out.total = 0;
  if (out.perDay && typeof out.perDay === "object") out.perDay = Object.fromEntries(Object.keys(out.perDay).map((d) => [d, 0]));
  return out;
}

/** Replace every numeric money field with 0 (in place on a copy). `mark`: also mark the objects that had one. */
export function redactMoney<T>(value: T, mark = false): T {
  const walk = (v: any, depth: number): any => {
    if (depth > 40 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    let hid = false;
    const beside = new Set(MONEY_BESIDE.filter((m) => m.beside in v).flatMap((m) => m.keys));
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "number" && (beside.has(k) || (MONEY_KEY.test(k) && !NOT_MONEY.has(k)))) { out[k] = 0; hid = true; }
      else if (TIP_POOL.test(k) && x && typeof x === "object" && !Array.isArray(x)) out[k] = redactTipPool(walk(x, depth + 1), mark);
      else out[k] = walk(x, depth + 1);
    }
    if (hid && mark) out[PAY_HIDDEN] = true;
    return out;
  };
  return walk(value, 0);
}

/** What someone without "pay.view" gets instead of `body`. A timesheet is marked as a whole, so any edit of it keeps the mark. */
function hidePayIn(body: any, path: string): any {
  if (SALES_BY_DATE.test(path)) return zeroNumbers(body);
  const out = redactMoney(body, true);
  return out.doc && typeof out.doc === "object" ? { ...out, doc: { ...out.doc, [PAY_HIDDEN]: true } } : out;
}

const TIMESHEET = /^\/timesheets\/([^/]+)\/?$/i;
/**
 * Whether a request would save hidden zeros over real pay. Pages from before the marks
 * don't say they had the real amounts (`sawPay`), so theirs are compared with what is saved.
 */
async function sendsHiddenPay(req: Request): Promise<boolean> {
  if (!req.body || typeof req.body !== "object") return false;
  if (hasHiddenPay(req.body)) return true;
  const id = req.method === "PUT" && req.body.doc && req.body.sawPay !== true ? TIMESHEET.exec(req.path)?.[1] : undefined;
  if (!id) return false;
  const row = await (await db()).getTimesheet(id);
  return !!row && looksZeroed(req.body.doc, { employees: row.wages_json, manualEmployees: row.manual_employees_json, payExtras: row.meta_json?.payExtras });
}
const HIDDEN_PAY_MESSAGE = "This was opened while pay was hidden from you, so its amounts are blank and can't be saved. Reload the page to get the real ones.";

const WITH_USER = new Set(["/bootstrap", "/auth/me", "/auth/status"]);

/**
 * Mounted on /api after sign-in. Adds `permissions` to the user in the
 * bootstrap / me / status payloads, hides money from users without "pay.view",
 * and refuses anything that sends hidden amounts back.
 */
export function permissionsMiddleware() {
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = res.locals.user as UserRecord | undefined;
    if (!user) return next();
    let perms: Permission[];
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (!(await sendsHiddenPay(req))) return next();
        // Open pages (older ones too) answer a 409 by offering to load the saved version.
        return res.status((await permissionsOf(user)).includes("pay.view") ? 409 : 403).json({ error: HIDDEN_PAY_MESSAGE, payHidden: true });
      }
      perms = await permissionsOf(user);
    } catch (err) { return next(err); }
    const hidePay = !perms.includes("pay.view");
    const p = req.path; // req.path changes once the request reaches a route
    const addUser = WITH_USER.has(p);
    if (!hidePay && !addUser) return next();
    const json = res.json.bind(res);
    res.json = (body: any) => {
      let out = body;
      if (res.statusCode < 400 && out && typeof out === "object") {
        if (hidePay && !p.startsWith("/auth/")) { out = hidePayIn(out, p); res.setHeader("X-Pay-Hidden", "1"); }
        if (addUser) {
          if (p === "/auth/me") out = { ...out, permissions: perms };
          else if (out.user && typeof out.user === "object") out = { ...out, user: { ...out.user, permissions: perms } };
        }
      }
      return json(out);
    };
    next();
  };
}

// ── Routes (owner / admin: no POLICY rule, so the default applies) ───────────
const tableSchema = z.object(Object.fromEntries(LIMITED_ROLES.map((r) => [r, z.object(Object.fromEntries(PERMISSIONS.map((p) => [p, z.boolean().optional()]))).partial()])) as Record<string, z.ZodTypeAny>).partial();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

export function registerPermissionRoutes(app: Express) {
  app.use("/api", permissionsMiddleware());

  app.get("/api/permissions", h(async (_req, res) => {
    res.json({ roles: await getRolePermissions(), defaults: DEFAULT_ROLE_PERMISSIONS, info: PERMISSION_INFO, permissions: PERMISSIONS });
  }));

  app.put("/api/permissions", h(async (req, res) => {
    const body = tableSchema.parse(req.body ?? {});
    const before = await getRolePermissions();
    const merged = Object.fromEntries(LIMITED_ROLES.map((r) => [r, { ...before[r], ...(body[r] ?? {}) }]));
    const after = await saveRolePermissions(merged);
    const changes: string[] = [];
    for (const r of LIMITED_ROLES) {
      for (const p of PERMISSIONS) {
        if (before[r][p] !== after[r][p]) changes.push(`${r}: ${after[r][p] ? "+" : "-"}${p}`);
      }
    }
    if (changes.length) audit({ ...actorOf(req, res), action: "permissions.update", target: "roles", detail: changes.join(", ") });
    res.json({ roles: after });
  }));

  app.post("/api/permissions/reset", h(async (req, res) => {
    const after = await saveRolePermissions(DEFAULT_ROLE_PERMISSIONS);
    audit({ ...actorOf(req, res), action: "permissions.update", target: "roles", detail: "reset to defaults" });
    res.json({ roles: after });
  }));
}
